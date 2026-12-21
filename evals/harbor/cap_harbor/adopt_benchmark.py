"""Adopt a proven generated benchmark task into a PR-10 change set via the verified release's `changes.py draft` (S6a).

Never writes `change.json` or `cap_ops/changes/` directly: overlays the proven task under
`evals/harbor/tasks/<task_repo>/<task_slug>/` and updates `evals/harbor/envs/<env>/suites/<suite_name>{,.profile}.yaml` as plain
YAML, then shells out to `python3 -I <release>/ops/cap_kit_ops/changes.py draft`.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path
from typing import Any

import yaml

ENV_RE = re.compile(r"^[a-z][a-z0-9-]*$")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
TASK_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._/-]{0,127}$")
WORK_TYPE_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,63}$")
CHANGE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
COVERS_SKILL_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
COVERS_MCP_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$")
COVERS_HARNESS_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f\x85\u2028\u2029]")
TOML_SECTION_HEADER_RE = re.compile(r"^\s*\[[^\]]+\]\s*(?:#.*)?$")
MAX_COVERS_ITEMS = 32
EXEC_TASK_FILES = ("tests/test.sh", "tests/verify.sh", "solution/solve.sh", "solution/weak.sh")


def validate_covers_list(
    raw: list[str] | tuple[str, ...] | None,
    *,
    field_name: str,
    pattern: re.Pattern[str],
) -> list[str]:
    """Validate an optional `covers_*` metadata list (no '${', no '..', no control chars, strict regex, deduplicated)."""
    if raw is None:
        return []
    if not isinstance(raw, (list, tuple)):
        raise ValueError(f"{field_name} must be a list of strings, got {type(raw).__name__}")
    if len(raw) > MAX_COVERS_ITEMS:
        raise ValueError(f"{field_name} exceeds maximum of {MAX_COVERS_ITEMS} entries (got {len(raw)})")
    cleaned: list[str] = []
    seen: set[str] = set()
    for idx, item in enumerate(raw):
        if not isinstance(item, str):
            raise ValueError(f"{field_name}[{idx}] must be a string, got {type(item).__name__}")
        if CONTROL_CHARS_RE.search(item):
            raise ValueError(f"{field_name}[{idx}] {item!r} contains forbidden control characters")
        val = item.strip()
        if not val:
            raise ValueError(f"{field_name}[{idx}] cannot be empty")
        if "${" in val:
            raise ValueError(f"{field_name}[{idx}] must not contain '${{' template syntax")
        if ".." in val or "/" in val or "\\" in val:
            raise ValueError(f"{field_name}[{idx}] {val!r} contains forbidden characters")
        if not pattern.fullmatch(val):
            raise ValueError(f"invalid {field_name}[{idx}] {val!r}: expected {pattern.pattern}")
        if val not in seen:
            seen.add(val)
            cleaned.append(val)
    return cleaned


def validate_covers_metadata(
    *,
    covers_skills: list[str] | tuple[str, ...] | None = None,
    covers_mcp_servers: list[str] | tuple[str, ...] | None = None,
    covers_harnesses: list[str] | tuple[str, ...] | None = None,
) -> tuple[list[str], list[str], list[str]]:
    return (
        validate_covers_list(covers_skills, field_name="covers_skills", pattern=COVERS_SKILL_RE),
        validate_covers_list(covers_mcp_servers, field_name="covers_mcp_servers", pattern=COVERS_MCP_RE),
        validate_covers_list(covers_harnesses, field_name="covers_harnesses", pattern=COVERS_HARNESS_RE),
    )


def _apply_covers_metadata_to_task_toml(
    toml_path: Path,
    *,
    covers_skills: list[str],
    covers_mcp_servers: list[str],
    covers_harnesses: list[str],
) -> None:
    """Write validated `covers_*` string lists into `[metadata]` of `toml_path` and verify round-trip via `tomllib`."""
    updates: list[tuple[str, list[str]]] = []
    if covers_skills:
        updates.append(("covers_skills", covers_skills))
    if covers_mcp_servers:
        updates.append(("covers_mcp_servers", covers_mcp_servers))
    if covers_harnesses:
        updates.append(("covers_harnesses", covers_harnesses))
    if not updates:
        return

    raw = toml_path.read_text(encoding="utf-8")
    if "${" in raw:
        raise ValueError("generated task.toml must not contain '${' template syntax")
    parsed_before = tomllib.loads(raw)
    existing_meta = parsed_before.get("metadata")
    if existing_meta is not None and not isinstance(existing_meta, dict):
        raise ValueError("task.toml [metadata] must be a TOML table")

    update_keys = {k for k, _ in updates}
    rendered_kv_lines = [
        f"{key} = [{', '.join(json.dumps(v) for v in vals)}]"
        for key, vals in updates
    ]

    lines = raw.splitlines()
    meta_header_idx: int | None = None
    meta_end_idx: int = len(lines)
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if meta_header_idx is None:
            if stripped == "[metadata]" or re.fullmatch(r"\[metadata\]\s*#.*", stripped):
                meta_header_idx = idx
        elif TOML_SECTION_HEADER_RE.fullmatch(line):
            meta_end_idx = idx
            break

    if meta_header_idx is None:
        out_lines = list(lines)
        if out_lines and out_lines[-1].strip() != "":
            out_lines.append("")
        out_lines.append("[metadata]")
        out_lines.extend(rendered_kv_lines)
    else:
        kept_meta_lines: list[str] = []
        for line in lines[meta_header_idx + 1 : meta_end_idx]:
            key_match = re.match(r"^\s*([A-Za-z0-9_-]+)\s*=", line)
            if key_match and key_match.group(1) in update_keys:
                continue
            kept_meta_lines.append(line)
        while kept_meta_lines and kept_meta_lines[-1].strip() == "":
            kept_meta_lines.pop()
        out_lines = [
            *lines[: meta_header_idx + 1],
            *kept_meta_lines,
            *rendered_kv_lines,
            "",
            *lines[meta_end_idx:],
        ]

    rendered = "\n".join(out_lines).rstrip() + "\n"
    if "${" in rendered:
        raise ValueError("rendered task.toml must not contain '${' template syntax")
    parsed_after = tomllib.loads(rendered)
    after_meta = parsed_after.get("metadata")
    if not isinstance(after_meta, dict):
        raise ValueError("rendered task.toml is missing [metadata] table")
    for key, vals in updates:
        if after_meta.get(key) != vals:
            raise ValueError(f"rendered task.toml [metadata].{key} round-trip mismatch")
    toml_path.write_text(rendered, encoding="utf-8")


VALID_PROOF_STATUSES = frozenset({"proven", "not_proven"})


def _apply_proof_status_to_task_toml(toml_path: Path, proof_status: str) -> None:
    """Write `proof_status` ('proven' | 'not_proven') into `[metadata]` of `toml_path` and verify round-trip via `tomllib`."""
    if proof_status not in VALID_PROOF_STATUSES:
        raise ValueError(f"invalid proof_status {proof_status!r}: expected one of {sorted(VALID_PROOF_STATUSES)}")
    raw = toml_path.read_text(encoding="utf-8")
    if "${" in raw:
        raise ValueError("task.toml must not contain '${' template syntax")
    parsed_before = tomllib.loads(raw)
    existing_meta = parsed_before.get("metadata")
    if existing_meta is not None and not isinstance(existing_meta, dict):
        raise ValueError("task.toml [metadata] must be a TOML table")

    rendered_line = f"proof_status = {json.dumps(proof_status)}"
    lines = raw.splitlines()
    meta_header_idx: int | None = None
    meta_end_idx: int = len(lines)
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if meta_header_idx is None:
            if stripped == "[metadata]" or re.fullmatch(r"\[metadata\]\s*#.*", stripped):
                meta_header_idx = idx
        elif TOML_SECTION_HEADER_RE.fullmatch(line):
            meta_end_idx = idx
            break

    if meta_header_idx is None:
        out_lines = list(lines)
        if out_lines and out_lines[-1].strip() != "":
            out_lines.append("")
        out_lines.append("[metadata]")
        out_lines.append(rendered_line)
    else:
        kept_meta_lines = [
            line for line in lines[meta_header_idx + 1 : meta_end_idx]
            if not re.match(r"^\s*proof_status\s*=", line)
        ]
        while kept_meta_lines and kept_meta_lines[-1].strip() == "":
            kept_meta_lines.pop()
        out_lines = [
            *lines[: meta_header_idx + 1],
            *kept_meta_lines,
            rendered_line,
            "",
            *lines[meta_end_idx:],
        ]

    rendered = "\n".join(out_lines).rstrip() + "\n"
    if "${" in rendered:
        raise ValueError("rendered task.toml must not contain '${' template syntax")
    parsed_after = tomllib.loads(rendered)
    after_meta = parsed_after.get("metadata")
    if not isinstance(after_meta, dict) or after_meta.get("proof_status") != proof_status:
        raise ValueError("rendered task.toml [metadata].proof_status round-trip mismatch")
    toml_path.write_text(rendered, encoding="utf-8")


def _ensure_harbor_path() -> None:
    harbor_dir = str(Path(__file__).resolve().parent.parent)
    if harbor_dir not in sys.path:
        sys.path.insert(0, harbor_dir)


def _check_regex(pattern: re.Pattern[str], value: str, label: str) -> str:
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise ValueError(f"invalid {label} {value!r}: expected {pattern.pattern}")
    return value


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return float(value)


DEFAULT_MARGIN = 0.10


def default_margin_rationale(margin: float) -> str:
    return f"Default non-inferiority margin ({margin:g} pass-rate drop); refine with suite planner before go/no-go."


def _check_margin(margin: float) -> float:
    val = _finite_number(margin)
    if val is None or not (0.0 < val < 1.0):
        raise ValueError(f"margin must be a finite float strictly between 0 and 1, got {margin!r}")
    return round(val, 4)


def _check_margin_rationale(value: str | None) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > 300:
        raise ValueError("margin_rationale must be a non-empty string (<= 300 chars)")
    cleaned = value.strip()
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cleaned):
        raise ValueError("margin_rationale must not contain control characters")
    return cleaned


def _check_proof_entry(
    entry: Any,
    label: str,
    *,
    require_pass: bool = False,
    require_zero: bool = False,
    require_below_one: bool = False,
    require_integrity: bool = True,
) -> None:
    if not isinstance(entry, dict):
        raise ValueError(f"{label} proof entry must be a dict, got {entry!r}")
    reward = _finite_number(entry.get("reward"))
    integrity = _finite_number(entry.get("integrity")) if "integrity" in entry else None
    if reward is None:
        raise ValueError(f"{label} proof has invalid reward: {entry!r}")
    if require_integrity and (integrity is None or integrity < 1.0):
        raise ValueError(f"{label} proof has invalid reward/integrity: {entry!r}")
    if "integrity" in entry and (integrity is None or integrity < 1.0):
        raise ValueError(f"{label} proof has invalid integrity: {entry!r}")
    if require_pass and reward < 1.0:
        raise ValueError(f"{label} proof did not pass (>= 1.0): {entry!r}")
    if require_zero and reward != 0.0:
        raise ValueError(f"{label} proof did not score 0.0: {entry!r}")
    if require_below_one and reward >= 1.0:
        raise ValueError(f"{label} proof scored >= 1.0 (must fail hidden tests): {entry!r}")


def verify_uploaded_proof_report(
    proof_dir: Path,
    *,
    expected_files_manifest: dict[str, str],
    task_dir: Path,
    code_dir: Path,
) -> dict[str, Any]:
    """Check a proof against the manifest-verified, scanned private task copy and the installed kit."""
    _ensure_harbor_path()
    from cap_harbor import benchmark_gen, benchmark_metrics

    proof_dir = Path(proof_dir)
    if proof_dir.is_symlink() or not proof_dir.is_dir():
        raise ValueError(f"uploaded proof directory must be a non-symlink directory: {proof_dir}")
    report_path = proof_dir / "report.json"
    if report_path.is_symlink() or not report_path.is_file():
        raise ValueError(f"uploaded proof report not found: {report_path}")
    report = json.loads(report_path.read_text(encoding="utf-8"))
    if not isinstance(report, dict) or report.get("source") != "uploaded_task":
        raise ValueError("uploaded proof report must have source='uploaded_task'")
    if report.get("status") != "passed":
        raise ValueError(f"cannot adopt uploaded task with proof status={report.get('status')!r} (must be 'passed')")
    if not isinstance(report.get("static_issues"), list) or report["static_issues"]:
        raise ValueError("cannot adopt uploaded task with non-empty or invalid static_issues")
    if not isinstance(report.get("lint_errors"), list) or report["lint_errors"]:
        raise ValueError("cannot adopt uploaded task with non-empty or invalid lint_errors")
    proven_manifest = report.get("files_manifest")
    if not isinstance(proven_manifest, dict) or proven_manifest != expected_files_manifest:
        raise ValueError(
            "uploaded proof report files_manifest does not match staged task files (re-run proof on the current task)"
        )
    proof = report.get("proof")
    if not isinstance(proof, dict) or proof.get("passed") is not True or proof.get("errors") != []:
        raise ValueError("uploaded task proof did not pass cleanly")

    has_weak = "solution/weak.sh" in expected_files_manifest
    observation_pair = benchmark_gen._uses_studio_observation_pair(task_dir, code_dir)
    metadata = tomllib.loads((task_dir / "task.toml").read_text(encoding="utf-8")).get("metadata", {})
    if observation_pair or "studio_lookup_metric" in metadata:
        # Only the scanned bytes select the observation contract. A report cannot
        # change test ownership, drop a required metric or choose evaluator code.
        tests = task_dir / "tests"
        expected = json.loads((tests / "expected_tests.json").read_text(encoding="utf-8"))["tests"]
        metrics = benchmark_metrics.validate_metrics_file(tests / "metrics.json", expected)
        if report.get("proof_id") != proof_dir.name or report.get("metrics") != metrics:
            raise ValueError("Studio proof identity or metrics do not match the staged task")
        if (proof.get("weak") is not None) != has_weak:
            raise ValueError("Studio proof weak control does not match the staged task")
        # Recheck the approved gate against the task's own mappings. A report
        # from an earlier verifier may have failed only an unrelated assertion.
        passed, errors = benchmark_gen._evaluate_uploaded_proof(
            code_dir, task_dir=task_dir, good=proof.get("good"), nop=proof.get("nop"), weak=proof.get("weak"),
            require_weak=has_weak, metrics=metrics, script_errors={},
        )
        if not passed or errors:
            raise ValueError("Studio proof failed revalidation against the staged task")
        if not observation_pair:
            return report
        # The evaluator knows the metric map but not the unclaimed required IDs.
        # Shared gates count once, and exclusively report-only IDs never count.
        specs = metrics["metrics"].values()
        gated = {t for spec in specs if spec["kind"] == "gating" for t in spec["tests"]}
        unclaimed = set(expected) - {t for spec in specs for t in spec["tests"]}
        for case in ("nop", "weak"):
            if proof.get(case) is not None and proof[case]["required_failures"] > len(gated | unclaimed):
                raise ValueError(f"Studio proof has more {case} failures than required checks")
        return report

    for case in ("good", "nop", "weak"):
        row = proof.get(case)
        if isinstance(row, dict) and (
            "studio_incomplete" in row or any(key.partition(".")[0] == "missing_observation" for key in row)
        ):
            raise ValueError("Observation markers require the trusted Studio verifier pair")

    uses_from_session_tpl = (
        "tests/verify.sh" in expected_files_manifest or "tests/run_tests.py" in expected_files_manifest
    )
    _check_proof_entry(proof.get("good"), "good", require_pass=True, require_integrity=uses_from_session_tpl)
    _check_proof_entry(proof.get("nop"), "nop", require_zero=True, require_integrity=uses_from_session_tpl)
    weak_entry = proof.get("weak")
    if has_weak and weak_entry is None:
        raise ValueError("uploaded task has solution/weak.sh but proof.weak is missing")
    if weak_entry is not None:
        _check_proof_entry(weak_entry, "weak", require_below_one=True, require_integrity=uses_from_session_tpl)
    return report


PROVE_UPLOADED_GUIDANCE = (
    "prove it: run cap-benchmark-generate with job_parameters "
    "mode=prove_uploaded, proof_id=<id>, task_dir=<staged path>, task_slug=<slug>, "
    "then re-run the adopt with proof_id=<id>"
)


def assert_unproven_suite_allowed(profile: dict[str, Any], *, suite_name: str) -> None:
    """Fail closed: an unproven uploaded task may sit ONLY in a non-gating diagnostic suite."""
    role = str(profile.get("suite_role") or "").strip().lower()
    if role in ("value", "guard"):
        raise ValueError(
            f"cannot attach unproven uploaded task to suite {suite_name!r} with suite_role={role!r}: "
            f"{PROVE_UPLOADED_GUIDANCE}, or target a diagnostic suite"
        )
    if role not in ("diagnostic", "targeted"):
        raise ValueError(
            f"cannot attach unproven uploaded task to suite {suite_name!r} without suite_role='diagnostic': "
            f"unproven uploaded tasks cannot enter value, guard, or undeclared gating suites ({PROVE_UPLOADED_GUIDANCE})"
        )
    if "margin" in profile and profile.get("margin") is not None:
        raise ValueError(
            f"cannot attach unproven uploaded task to gating suite {suite_name!r} (profile sets margin={profile.get('margin')!r}): "
            f"{PROVE_UPLOADED_GUIDANCE}, or target a non-gating diagnostic suite"
        )
    if profile.get("anchors"):
        raise ValueError(
            f"cannot attach unproven uploaded task to suite {suite_name!r} with anchors configured: "
            f"{PROVE_UPLOADED_GUIDANCE}, or target a non-gating diagnostic suite"
        )
    if str(profile.get("kind") or "capability").strip().lower() != "regression":
        raise ValueError(
            f"cannot attach unproven uploaded task to capability suite {suite_name!r}: "
            f"diagnostic suites holding unproven tasks must set kind='regression' with no margin ({PROVE_UPLOADED_GUIDANCE})"
        )


def verify_generation_report(gen_dir: Path) -> dict[str, Any]:
    """Fail closed unless `<gen_dir>/report.json` matches `benchmark_gen.py`'s passed schema (integrity, static, lint, proof)."""
    gen_dir = Path(gen_dir)
    if gen_dir.is_symlink() or not gen_dir.is_dir():
        raise ValueError(f"generation directory must be a non-symlink directory: {gen_dir}")
    report_path = gen_dir / "report.json"
    if report_path.is_symlink() or not report_path.is_file():
        raise ValueError(f"generation report not found: {report_path}")
    report = json.loads(report_path.read_text(encoding="utf-8"))
    if not isinstance(report, dict) or report.get("status") != "passed":
        raise ValueError(f"cannot adopt generation with status={report.get('status')!r} (must be 'passed')")
    gi = report.get("gen_integrity")
    if not isinstance(gi, dict) or gi.get("verdict") not in ("clean", "suspicious"):
        raise ValueError(f"cannot adopt generation with gen_integrity={gi!r}")
    if not isinstance(report.get("static_issues"), list) or report["static_issues"]:
        raise ValueError("cannot adopt generation with non-empty or invalid static_issues")
    if not isinstance(report.get("lint_errors"), list) or report["lint_errors"]:
        raise ValueError("cannot adopt generation with non-empty or invalid lint_errors")

    proof = report.get("proof")
    if not isinstance(proof, dict) or proof.get("passed") is not True or proof.get("errors") != []:
        raise ValueError("generation report proof did not pass cleanly")
    _check_proof_entry(proof.get("good"), "good", require_pass=True)
    _check_proof_entry(proof.get("nop"), "nop", require_zero=True)

    task_dir = gen_dir / "task"
    sol_dir = task_dir / "solution"
    weak_sh = sol_dir / "weak.sh"
    for p in (task_dir, sol_dir, weak_sh):
        if p.is_symlink():
            raise ValueError(f"symlink not allowed in generated task: {p}")
    has_weak = weak_sh.is_file()
    weak_entry = proof.get("weak")
    if has_weak and weak_entry is None:
        raise ValueError("task has solution/weak.sh but proof.weak is missing")
    if weak_entry is not None:
        _check_proof_entry(weak_entry, "weak", require_below_one=True)
    return report


def _raise_walk_error(err: OSError) -> None:
    raise ValueError(f"unreadable directory during copy: {err.filename or err}") from None


def _copy_no_symlinks(src: Path, dst: Path, *, skip_root_names: set[str] | None = None) -> None:
    if src.is_symlink() or not src.is_dir():
        raise ValueError(f"expected non-symlink directory: {src}")
    dst.mkdir(parents=True, exist_ok=True)
    for top, dirs, files in os.walk(src, followlinks=False, onerror=_raise_walk_error):
        top_path = Path(top)
        rel_dir = top_path.relative_to(src)
        for name in sorted(dirs):
            p = top_path / name
            if p.is_symlink():
                raise ValueError(f"symlink not allowed: {p}")
            (dst / rel_dir / name).mkdir(parents=True, exist_ok=True)
        for name in sorted(files):
            if rel_dir == Path(".") and skip_root_names and name in skip_root_names:
                continue
            p = top_path / name
            if p.is_symlink() or not p.is_file():
                raise ValueError(f"non-regular file or symlink not allowed: {p}")
            shutil.copyfile(p, dst / rel_dir / name)


def _dump_plain_yaml(data: dict[str, Any], label: str) -> str:
    _ensure_harbor_path()
    from cap_harbor import plain_yaml
    from cap_harbor.draft_change import dump_plain_yaml

    text = dump_plain_yaml(data)
    if problems := plain_yaml.problems(text):
        raise ValueError(f"rendered {label} is not plain YAML: {'; '.join(problems)}")
    return text


def _load_plain_yaml_dict(path: Path, default: dict[str, Any]) -> dict[str, Any]:
    _ensure_harbor_path()
    from cap_harbor import plain_yaml

    if not path.is_file():
        return default
    raw = path.read_text(encoding="utf-8")
    if problems := plain_yaml.problems(raw):
        raise ValueError(f"existing {path.name} is not plain YAML: {'; '.join(problems)}")
    loaded = yaml.safe_load(raw)
    if loaded is None:
        return default
    if not isinstance(loaded, dict):
        raise ValueError(f"existing {path.name} must be a YAML mapping")
    return loaded


def _load_plain_data_file(path: Path, label: str) -> Any:
    _ensure_harbor_path()
    from cap_harbor import plain_yaml

    p = Path(path)
    if p.is_symlink() or not p.is_file():
        raise ValueError(f"{label} file not found or is a symlink: {p}")
    raw = p.read_text(encoding="utf-8")
    if p.suffix.lower() == ".json":
        try:
            return json.loads(raw)
        except ValueError as exc:
            raise ValueError(f"{label} is not valid JSON: {exc}") from exc
    if problems := plain_yaml.problems(raw):
        raise ValueError(f"{label} is not plain YAML: {'; '.join(problems)}")
    try:
        return yaml.safe_load(raw)
    except yaml.YAMLError as exc:
        raise ValueError(f"{label} is not valid YAML: {exc}") from exc


def _resolve_value_profile_inputs(
    value_export: Path | None,
    value_plan: Path | None,
    suite_name: str,
) -> dict[str, Any] | None:
    """Validate optional (`value_export`, `value_plan`) pair and extract arguments for `build_value_suite_profile`."""
    if value_export is None and value_plan is None:
        return None
    if value_export is None or value_plan is None:
        raise ValueError("--value-export and --value-plan must be provided together when adopting a value suite")
    export_doc = _load_plain_data_file(value_export, "value_export")
    if not isinstance(export_doc, dict):
        raise ValueError("value_export must be a JSON/YAML mapping")
    if export_doc.get("suite_name") != suite_name:
        raise ValueError(
            f"value_export is for suite {export_doc.get('suite_name')!r}, not {suite_name!r}: export the suite you adopt"
        )
    manifest = export_doc.get("sample_manifest") if isinstance(export_doc.get("sample_manifest"), dict) else export_doc
    if not isinstance(manifest, dict):
        raise ValueError("value_export must contain a sample_manifest mapping")
    if export_doc.get("diagnostic_only") is True or manifest.get("diagnostic_only") is True:
        raise ValueError("refused: cannot adopt a value suite from a diagnostic-only export (unreviewed sessions expired)")
    seed = manifest.get("seed")
    draw_count = manifest.get("draw_count")
    selection_rule = manifest.get("selection_rule")
    if (
        not isinstance(seed, str)
        or not seed.strip()
        or isinstance(draw_count, bool)
        or not isinstance(draw_count, int)
        or draw_count < 1
        or not isinstance(selection_rule, str)
        or not selection_rule.strip()
    ):
        raise ValueError(
            "value_export sample_manifest requires non-empty string 'seed', positive int 'draw_count', and non-empty 'selection_rule'"
        )

    plan_doc = _load_plain_data_file(value_plan, "value_plan")
    if not isinstance(plan_doc, dict):
        raise ValueError("value_plan must be a JSON/YAML mapping")
    if plan_doc.get("preview_only") is True:
        raise ValueError("refused: cannot adopt a value suite from a preview_only stand-in plan")
    if "suite_name" in plan_doc and plan_doc["suite_name"] != suite_name:
        raise ValueError(f"value_plan is for suite {plan_doc['suite_name']!r}, not {suite_name!r}: plan the suite you adopt")
    pf = plan_doc.get("profile_fields") if isinstance(plan_doc.get("profile_fields"), dict) else {}
    raw_margin = pf.get("margin", plan_doc.get("margin"))
    raw_rationale = pf.get("margin_rationale", plan_doc.get("margin_rationale"))
    raw_target_gain = pf.get("target_gain", plan_doc.get("target_gain", plan_doc.get("theta_w")))
    raw_power = pf.get("power", plan_doc.get("power"))
    raw_digest = pf.get("pre_registration_digest", plan_doc.get("pre_registration_digest"))
    raw_anchors = pf.get("anchors")
    if raw_margin is None or isinstance(raw_margin, bool) or not isinstance(raw_margin, (int, float)) or not (0.0 < raw_margin < 1.0):
        raise ValueError("value_plan requires a valid numeric margin in (0, 1)")
    if not isinstance(raw_rationale, str) or not raw_rationale.strip():
        raise ValueError("value_plan requires a non-empty margin_rationale")
    plan_record = pf.get("plan_record")
    if plan_record is None:
        raise ValueError(
            "refused: a value suite needs its plan record, and this plan has none. Re-run cap_harbor.plan_suite with "
            "--calibration-counts, --sample-manifest, --sample-seed, --frame-start and --frame-end, and adopt the output it writes"
        )
    if not isinstance(plan_record, dict):
        raise ValueError("value_plan plan_record must be a mapping")
    # A Safe-claim value suite has no target gain (its claim is no drop past the margin); a Better one must have one.
    safe_claim = plan_record.get("claim") == "safe"
    if raw_target_gain is None and safe_claim:
        target_gain = None
    elif raw_target_gain is None or isinstance(raw_target_gain, bool) or not isinstance(raw_target_gain, (int, float)) or not (0.0 < raw_target_gain < 1.0):
        raise ValueError("value_plan requires a valid target_gain / theta_w in (0, 1)")
    else:
        target_gain = float(raw_target_gain)
    if raw_power is None or isinstance(raw_power, bool) or not isinstance(raw_power, (int, float)) or not (0.0 < raw_power < 1.0):
        raise ValueError("value_plan requires a valid power in (0, 1)")
    if not isinstance(raw_digest, str) or len(raw_digest) != 64 or any(c not in "0123456789abcdef" for c in raw_digest):
        raise ValueError("value_plan requires a 64-char lowercase hex pre_registration_digest")
    if raw_anchors is not None and (not isinstance(raw_anchors, list) or not all(isinstance(x, str) for x in raw_anchors)):
        raise ValueError("value_plan anchors must be a list of strings when present")
    from cap_harbor.plan_suite import check_draw_against_record

    if problems := check_draw_against_record(plan_record, manifest, pre_registration_digest=raw_digest):
        raise ValueError(f"refused: value_plan's plan_record doesn't match the draw: {'; '.join(problems)}")
    return {
        "margin": float(raw_margin),
        "margin_rationale": raw_rationale.strip(),
        "target_gain": target_gain,
        "power": float(raw_power),
        "pre_registration_digest": raw_digest,
        "sample_manifest": dict(manifest),
        "guard_anchors": list(raw_anchors) if raw_anchors is not None else [],
        "plan_record": dict(plan_record),
    }


def _update_suite_files(
    edited: Path, *, env: str, suite_name: str, task_rel_path: str, task_name: str, work_type: str, margin: float,
    margin_rationale: str | None = None,
    value_profile_inputs: dict[str, Any] | None = None,
    diagnostic_unproven: bool = False,
) -> None:
    _ensure_harbor_path()
    import gate
    from cap_harbor import session_intake

    suites_dir = edited / "evals" / "harbor" / "envs" / env / "suites"
    suites_dir.mkdir(parents=True, exist_ok=True)

    suite_path = suites_dir / f"{suite_name}.yaml"
    suite_cfg = _load_plain_yaml_dict(suite_path, {"environment": {"force_build": True}, "tasks": []})
    raw_tasks = suite_cfg.get("tasks", [])
    if not isinstance(raw_tasks, list):
        raise ValueError(f"{suite_path.name} tasks must be a list")
    tasks = list(raw_tasks)
    if not any(isinstance(t, dict) and t.get("path") == task_rel_path for t in tasks):
        tasks.append({"path": task_rel_path})
    suite_cfg["tasks"] = tasks
    suite_path.write_text(_dump_plain_yaml(suite_cfg, suite_path.name), encoding="utf-8")

    resolved_rationale = _check_margin_rationale(margin_rationale)
    profile_path = suites_dir / f"{suite_name}.profile.yaml"
    existing_profile = _load_plain_yaml_dict(profile_path, {})
    if diagnostic_unproven:
        if value_profile_inputs is not None:
            raise ValueError(
                f"cannot attach unproven uploaded task to value suite {suite_name!r}: {PROVE_UPLOADED_GUIDANCE}"
            )
        if existing_profile:
            assert_unproven_suite_allowed(existing_profile, suite_name=suite_name)
    raw_wt = existing_profile.get("work_types", {})
    if not isinstance(raw_wt, dict):
        raise ValueError(f"{profile_path.name} work_types must be a mapping")
    work_types = dict(raw_wt)
    raw_entry = work_types.get(work_type, {"weight": 1, "tasks": []})
    if not isinstance(raw_entry, dict):
        raise ValueError(f"{profile_path.name} work_types.{work_type} must be a mapping")
    entry = dict(raw_entry)
    wt_tasks = entry.get("tasks", [])
    if not isinstance(wt_tasks, list):
        raise ValueError(f"{profile_path.name} work_types.{work_type}.tasks must be a list")
    wt_tasks = list(wt_tasks)
    if task_name not in wt_tasks:
        wt_tasks.append(task_name)
    entry["tasks"] = wt_tasks
    work_types[work_type] = entry

    if diagnostic_unproven:
        profile_cfg = dict(existing_profile) if existing_profile else {
            "suite_role": "diagnostic",
            "kind": "regression",
            "anchors": [],
            "work_types": {},
        }
        profile_cfg["work_types"] = work_types
        assert_unproven_suite_allowed(profile_cfg, suite_name=suite_name)
    elif value_profile_inputs is not None:
        profile_cfg = session_intake.build_value_suite_profile(
            margin=value_profile_inputs["margin"],
            margin_rationale=resolved_rationale or value_profile_inputs["margin_rationale"],
            target_gain=value_profile_inputs["target_gain"],
            power=value_profile_inputs["power"],
            pre_registration_digest=value_profile_inputs["pre_registration_digest"],
            sample_manifest=value_profile_inputs["sample_manifest"],
            guard_anchors=value_profile_inputs["guard_anchors"],
            plan_record=value_profile_inputs["plan_record"],
            work_types=work_types,
        )
    else:
        profile_cfg = dict(existing_profile) if existing_profile else {
            "anchors": [],
            "margin": margin,
            "margin_rationale": resolved_rationale or default_margin_rationale(margin),
            "work_types": {},
        }
        profile_cfg.setdefault("anchors", [])
        profile_cfg.setdefault("margin", margin)
        if resolved_rationale is not None:
            profile_cfg["margin_rationale"] = resolved_rationale
        else:
            profile_cfg.setdefault("margin_rationale", default_margin_rationale(float(profile_cfg["margin"])))
        profile_cfg["work_types"] = work_types
    profile_path.write_text(_dump_plain_yaml(profile_cfg, profile_path.name), encoding="utf-8")
    gate.load_profile(profile_path)


def _read_task_name(task_src: Path) -> str:
    toml_path = task_src / "task.toml"
    if task_src.is_symlink() or toml_path.is_symlink() or not toml_path.is_file():
        raise ValueError(f"generated task folder missing non-symlink task.toml: {task_src}")
    raw = toml_path.read_text(encoding="utf-8")
    if "${" in raw:
        raise ValueError("generated task.toml must not contain '${' template syntax")
    toml_cfg = tomllib.loads(raw)
    task_name = (toml_cfg.get("task") or {}).get("name")
    if not isinstance(task_name, str) or not TASK_NAME_RE.fullmatch(task_name) or ".." in task_name:
        raise ValueError(f"invalid [task] name in generated task.toml: {task_name!r}")
    return task_name


def _resolve_changes_py(release: Path) -> Path:
    release = Path(release)
    ops_dir = release / "ops"
    pkg_dir = ops_dir / "cap_kit_ops"
    changes_py = pkg_dir / "changes.py"
    for p in (release, ops_dir, pkg_dir, changes_py):
        if p.is_symlink():
            raise ValueError(f"symlink not allowed in release path: {p}")
    if not changes_py.is_file():
        raise ValueError(f"release is missing ops/cap_kit_ops/changes.py: {changes_py}")
    return changes_py


def _stage_adopted_tree(
    installed: Path, task_src: Path, edited: Path, *,
    env: str, task_repo: str, task_slug: str, suite_name: str, task_name: str,
    work_type: str, margin: float, overwrite_task: bool,
    margin_rationale: str | None = None,
    covers_skills: list[str] | None = None,
    covers_mcp_servers: list[str] | None = None,
    covers_harnesses: list[str] | None = None,
    value_profile_inputs: dict[str, Any] | None = None,
) -> None:
    _copy_no_symlinks(installed, edited, skip_root_names={"INPUTS"})
    task_dst = edited / "evals" / "harbor" / "tasks" / task_repo / task_slug
    if task_dst.exists():
        if not overwrite_task:
            raise ValueError(f"task already exists in installed inputs: tasks/{task_repo}/{task_slug} (pass --overwrite-task to replace)")
        shutil.rmtree(task_dst)
    _copy_no_symlinks(task_src, task_dst)
    _apply_covers_metadata_to_task_toml(
        task_dst / "task.toml",
        covers_skills=covers_skills or [],
        covers_mcp_servers=covers_mcp_servers or [],
        covers_harnesses=covers_harnesses or [],
    )
    for rel in EXEC_TASK_FILES:
        if (p := task_dst / rel).is_file():
            os.chmod(p, 0o755)
    _update_suite_files(
        edited, env=env, suite_name=suite_name, task_rel_path=f"tasks/{task_repo}/{task_slug}",
        task_name=task_name, work_type=work_type, margin=margin, margin_rationale=margin_rationale,
        value_profile_inputs=value_profile_inputs,
    )


def _run_changes_draft(
    changes_py: Path, *, installed: Path, edited: Path, release: Path, out: Path,
    env: str, change_id: str, base_release: str, installed_digest: str | None, note: str,
) -> dict[str, Any]:
    cmd = [
        sys.executable, "-I", str(changes_py), "draft",
        "--env", env, "--id", change_id,
        "--installed", str(installed), "--edited", str(edited),
        "--base-release", base_release, "--release", str(release),
        "--out", str(out),
    ]
    if installed_digest:
        cmd += ["--installed-digest", installed_digest]
    if note:
        cmd.append(f"--note={note}")
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"changes.py draft failed (rc={proc.returncode}): {(proc.stderr or proc.stdout).strip()}")
    return json.loads(proc.stdout)


def _parse_csv_list(raw: str) -> list[str] | None:
    if not raw or not raw.strip():
        return None
    return [part.strip() for part in raw.split(",") if part.strip()]


def adopt_benchmark(
    *,
    gen_dir: Path,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    task_repo: str,
    task_slug: str,
    suite_name: str,
    work_type: str,
    margin: float = 0.10,
    margin_rationale: str | None = None,
    installed_digest: str | None = None,
    note: str = "",
    overwrite_task: bool = False,
    covers_skills: list[str] | tuple[str, ...] | None = None,
    covers_mcp_servers: list[str] | tuple[str, ...] | None = None,
    covers_harnesses: list[str] | tuple[str, ...] | None = None,
    value_export: Path | None = None,
    value_plan: Path | None = None,
    examples_table: str | None = None,
    sessions_volume: Path | None = None,
    spark: Any = None,
    retention_now: Any = None,
) -> dict[str, Any]:
    """Overlay a passed generated task into a copy of `installed` and invoke `<release>/ops/cap_kit_ops/changes.py draft`."""
    _check_regex(ENV_RE, env, "env")
    _check_regex(CHANGE_ID_RE, change_id, "change_id")
    _check_regex(SLUG_RE, task_repo, "task_repo")
    _check_regex(SLUG_RE, task_slug, "task_slug")
    _check_regex(SLUG_RE, suite_name, "suite_name")
    _check_regex(WORK_TYPE_RE, work_type, "work_type")
    checked_margin = _check_margin(margin)
    checked_rationale = _check_margin_rationale(margin_rationale)
    value_profile_inputs = _resolve_value_profile_inputs(value_export, value_plan, suite_name)
    clean_skills, clean_mcps, clean_harnesses = validate_covers_metadata(
        covers_skills=covers_skills,
        covers_mcp_servers=covers_mcp_servers,
        covers_harnesses=covers_harnesses,
    )

    report = verify_generation_report(gen_dir)
    task_src = Path(gen_dir) / "task"
    task_name = _read_task_name(task_src)
    metrics_path = task_src / "tests" / "metrics.json"
    if metrics_path.exists() or metrics_path.is_symlink():
        _ensure_harbor_path()
        from cap_harbor import benchmark_metrics

        expected_path = task_src / "tests" / "expected_tests.json"
        if expected_path.is_symlink() or not expected_path.is_file():
            raise ValueError(f"generated task has tests/metrics.json but is missing tests/expected_tests.json: {task_src}")
        expected_doc = json.loads(expected_path.read_text(encoding="utf-8"))
        expected_tests = expected_doc.get("tests") if isinstance(expected_doc, dict) else None
        if not isinstance(expected_tests, list) or not expected_tests:
            raise ValueError(f"tests/expected_tests.json has no test IDs: {expected_path}")
        benchmark_metrics.validate_metrics_file(metrics_path, expected_tests)
    changes_py = _resolve_changes_py(release)

    with tempfile.TemporaryDirectory(prefix="cap-adopt-") as tmp:
        edited = Path(tmp) / "edited"
        _stage_adopted_tree(
            Path(installed), task_src, edited, env=env, task_repo=task_repo, task_slug=task_slug,
            suite_name=suite_name, task_name=task_name, work_type=work_type, margin=checked_margin,
            margin_rationale=checked_rationale,
            overwrite_task=overwrite_task,
            covers_skills=clean_skills,
            covers_mcp_servers=clean_mcps,
            covers_harnesses=clean_harnesses,
            value_profile_inputs=value_profile_inputs,
        )
        drafted = _run_changes_draft(
            changes_py, installed=Path(installed), edited=edited, release=Path(release), out=Path(out),
            env=env, change_id=change_id, base_release=base_release, installed_digest=installed_digest, note=note,
        )

    # Start the 30-day post-adoption retention clock on every source example used to generate this task.
    source_example_ids: list[str] = []
    if isinstance(report.get("primary_example_id"), str) and report["primary_example_id"].strip():
        source_example_ids.append(report["primary_example_id"].strip())
    if isinstance(report.get("example_ids"), list):
        for eid in report["example_ids"]:
            if isinstance(eid, str) and eid.strip() and eid.strip() not in source_example_ids:
                source_example_ids.append(eid.strip())

    resolved_sessions_vol = sessions_volume
    if resolved_sessions_vol is None:
        # gen_dir layout: <sessions_volume>/<primary_example_id>/generated/<gen_id>
        candidate_vol = Path(gen_dir).parent.parent.parent
        if candidate_vol.is_dir() and not candidate_vol.is_symlink():
            resolved_sessions_vol = candidate_vol

    if source_example_ids and (examples_table or resolved_sessions_vol is not None):
        _ensure_harbor_path()
        from cap_harbor import session_intake

        eff_spark = spark
        if examples_table and eff_spark is None:
            from pyspark.sql import SparkSession

            eff_spark = SparkSession.builder.getOrCreate()
            eff_spark.conf.set("spark.sql.session.timeZone", "UTC")
        marked_ids = session_intake.mark_examples_adopted_in_table(
            eff_spark,
            examples_table,
            source_example_ids,
            volume_root=resolved_sessions_vol,
            now=retention_now,
        )
        drafted = {**drafted, "retention_marked_example_ids": marked_ids}
        if marked_ids:
            from datetime import timedelta

            purge_date = (session_intake._utc_now(retention_now) + timedelta(days=session_intake.RETENTION_DAYS)).date().isoformat()
            drafted["retention_purge_date"] = purge_date
            drafted["retention_notice"] = (
                f"source sessions for {', '.join(marked_ids)} purge on {purge_date} "
                f"({session_intake.RETENTION_DAYS} days); re-generation needs them before then"
            )

    return drafted


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Adopt a passed generated benchmark task via the release's changes.py draft.")
    for flag in ("--gen-dir", "--installed", "--release", "--out", "--env", "--id", "--base-release", "--task-slug", "--suite", "--work-type"):
        p.add_argument(flag, required=True)
    p.add_argument("--task-repo", default="custom")
    p.add_argument("--margin", type=float, default=0.10)
    p.add_argument("--margin-rationale", default="")
    p.add_argument("--installed-digest", default="")
    p.add_argument("--note", default="")
    p.add_argument("--overwrite-task", action="store_true")
    p.add_argument("--covers-skills", default="")
    p.add_argument("--covers-mcp-servers", default="")
    p.add_argument("--covers-harnesses", default="")
    p.add_argument("--value-export", default="", help="Path to ranked_manifest.json from value_export (requires --value-plan)")
    p.add_argument("--value-plan", default="", help="Path to plan_suite --job decide JSON/YAML output (requires --value-export)")
    p.add_argument("--examples-table", default="", help="Optional <catalog>.cap_evals.benchmark_examples table to mark adopted for 30-day retention")
    p.add_argument("--sessions-volume", default="", help="Optional benchmark_sessions volume root for updating metadata.json retention timestamps")
    return p


def main(argv: list[str] | None = None) -> None:
    a = build_parser().parse_args(argv)
    summary = adopt_benchmark(
        gen_dir=Path(a.gen_dir), installed=Path(a.installed), release=Path(a.release), out=Path(a.out),
        env=a.env, change_id=a.id, base_release=a.base_release, task_repo=a.task_repo, task_slug=a.task_slug,
        suite_name=a.suite, work_type=a.work_type, margin=a.margin,
        margin_rationale=a.margin_rationale or None,
        installed_digest=a.installed_digest or None, note=a.note, overwrite_task=a.overwrite_task,
        covers_skills=_parse_csv_list(a.covers_skills),
        covers_mcp_servers=_parse_csv_list(a.covers_mcp_servers),
        covers_harnesses=_parse_csv_list(a.covers_harnesses),
        value_export=Path(a.value_export) if a.value_export else None,
        value_plan=Path(a.value_plan) if a.value_plan else None,
        examples_table=a.examples_table.strip() or None,
        sessions_volume=Path(a.sessions_volume) if a.sessions_volume.strip() else None,
    )
    if summary.get("retention_notice"):
        print(summary["retention_notice"], file=sys.stderr)
    print(json.dumps(summary, indent=1, sort_keys=True))


if __name__ == "__main__":
    main()
