"""Deterministic change-set drafter for benchmark adoption and baseline promotion (`cap-draft-change`).

Runs via `cap_kit_evals.run` on Databricks Serverless (`run_as: cap-eval`, zero Sandbox, zero secrets).
Never writes `change.json` or `cap_ops/changes/` directly:
1. Validates every path-forming parameter against strict allowlist regexes (blocking `.`, `..`, `/`, `\\`).
2. Enforces `os.path.realpath` containment under fixed volume roots and rejects any symlinks.
3. Enforces draft-time entry-count (`CHANGE_ENTRIES = 10_000`) and byte-size (`FILE_MAX = 1 MiB`, `CHANGE_MAX = 20 MiB`) bounds.
4. Extracts ONLY `MANIFEST` and `ops/cap_kit_ops/changes.py` from `<releases_volume>/<base_release>/cap-kit-*.zip`
   into a temporary directory, verifying BOTH `sha256(MANIFEST) == base_release` AND that `ops/cap_kit_ops/changes.py`'s
   SHA-256 matches its single entry in `MANIFEST` before writing or executing anything.
5. Refuses to overwrite an existing `<changes_volume>/<change_id>` or `<changes_volume>/<change_id>.partial`.
6. Delegates `adopt` to `adopt_benchmark.adopt_benchmark()` and `promote_baseline` to plain-YAML `accepted.yaml` update
   checked by `gate.load_accepted()`, `gate.check_accepted_runs_spark()` / `gate.validate_accepted_runs()`, and
   `plain_yaml.problems()`, then invokes the verified release's `changes.py draft`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

ACTIONS = ("adopt", "promote_baseline")
ENV_RE = re.compile(r"^[a-z][a-z0-9-]*$")
CHANGE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
SAFE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
WORK_TYPE_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,63}$")
RUN_ID_RE = re.compile(r"^job-[A-Za-z0-9._-]{1,64}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f\x85\u2028\u2029]")

# Matches ops/cap_kit_ops/deploy.py:CHANGE_ENTRIES and ops/cap_kit_ops/changes.py:FILE_MAX, CHANGE_MAX
CHANGE_ENTRIES = 10_000
FILE_MAX = 1 << 20      # 1,048,576 bytes (1 MiB)
CHANGE_MAX = 20 << 20   # 20,971,520 bytes (20 MiB)


def _ensure_harbor_path() -> None:
    harbor_dir = str(Path(__file__).resolve().parent.parent)
    if harbor_dir not in sys.path:
        sys.path.insert(0, harbor_dir)


def _reject_path_meta(value: str, label: str) -> None:
    if value in (".", "..") or ".." in value or "/" in value or "\\" in value:
        raise ValueError(f"invalid {label} {value!r}: path metacharacters ('.', '..', '/', '\\') are forbidden")


def _check_regex(pattern: re.Pattern[str], value: str, label: str, *, allow_empty: bool = False) -> str:
    if not isinstance(value, str):
        raise ValueError(f"invalid {label}: expected string, got {type(value).__name__}")
    if allow_empty and value == "":
        return ""
    _reject_path_meta(value, label)
    if not pattern.fullmatch(value):
        raise ValueError(f"invalid {label} {value!r}: expected {pattern.pattern}")
    return value


def _check_date(value: str) -> str:
    _check_regex(DATE_RE, value, "accepted_on")
    try:
        datetime.strptime(value, "%Y-%m-%d")
    except ValueError as exc:
        raise ValueError(f"invalid accepted_on date {value!r}: {exc}") from None
    return value


def _check_margin(value: str) -> float:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"invalid margin {value!r}: expected float in (0.0, 1.0)")
    try:
        val = float(value)
    except ValueError as exc:
        raise ValueError(f"invalid margin {value!r}: {exc}") from None
    if not math.isfinite(val) or not (0.0 < val < 1.0):
        raise ValueError(f"invalid margin {value!r}: must be a finite float strictly between 0.0 and 1.0")
    return round(val, 4)


def _sanitize_audit_text(value: str, label: str, *, max_len: int = 512, required: bool = False) -> str:
    if not isinstance(value, str):
        raise ValueError(f"invalid {label}: expected string")
    cleaned = value.replace("\r", " ").replace("\n", " ").replace("\t", " ")
    cleaned = CONTROL_CHARS_RE.sub("", cleaned).strip()
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip()
    if required and not cleaned:
        raise ValueError(f"{label} is required and cannot be empty")
    return cleaned


def _check_contained(root: Path, target: Path, label: str) -> Path:
    """Verify `realpath(target)` is strictly inside `realpath(root)` and no existing component is a symlink."""
    if root.is_symlink():
        raise ValueError(f"{label} root must not be a symlink: {root}")
    real_root = os.path.realpath(root)
    real_target = os.path.realpath(target)
    if not real_target.startswith(real_root + os.sep):
        raise ValueError(f"{label} escapes fixed root {real_root}: {real_target}")
    # Check each existing relative component from root -> target for symlinks.
    try:
        rel = target.relative_to(root)
    except ValueError:
        raise ValueError(f"{label} {target} is not lexically under {root}") from None
    cur = root
    for part in rel.parts:
        cur = cur / part
        if cur.is_symlink():
            raise ValueError(f"symlink not allowed in {label} path: {cur}")
    return Path(real_target)


def _raise_walk_error(err: OSError) -> None:
    raise ValueError(f"unreadable directory during tree check: {err.filename or err}") from None


def _check_tree_no_symlinks_and_bounds(tree: Path, label: str) -> tuple[int, int]:
    """Walk `tree` with followlinks=False, reject symlinks/non-regular files, and enforce CHANGE_ENTRIES/FILE_MAX/CHANGE_MAX."""
    if tree.is_symlink() or not tree.is_dir():
        raise ValueError(f"{label} must be a non-symlink directory: {tree}")
    entries = 0
    total_bytes = 0
    for top, dirs, files in os.walk(tree, followlinks=False, onerror=_raise_walk_error):
        top_path = Path(top)
        for name in sorted(dirs):
            entries += 1
            if entries > CHANGE_ENTRIES:
                raise ValueError(f"{label} exceeds {CHANGE_ENTRIES} entries")
            d = top_path / name
            if d.is_symlink():
                raise ValueError(f"symlink not allowed in {label}: {d}")
        for name in sorted(files):
            entries += 1
            if entries > CHANGE_ENTRIES:
                raise ValueError(f"{label} exceeds {CHANGE_ENTRIES} entries")
            f = top_path / name
            if f.is_symlink() or not f.is_file():
                raise ValueError(f"symlink or non-regular file not allowed in {label}: {f}")
            size = f.stat(follow_symlinks=False).st_size
            if size > FILE_MAX:
                raise ValueError(f"{label} file {f.name} ({size} bytes) exceeds FILE_MAX ({FILE_MAX} bytes)")
            total_bytes += size
            if total_bytes > CHANGE_MAX:
                raise ValueError(f"{label} total size ({total_bytes} bytes) exceeds CHANGE_MAX ({CHANGE_MAX} bytes)")
    return entries, total_bytes


def _copy_no_symlinks(src: Path, dst: Path, *, skip_root_names: set[str] | None = None) -> None:
    _check_tree_no_symlinks_and_bounds(src, str(src))
    dst.mkdir(parents=True, exist_ok=True)
    for top, dirs, files in os.walk(src, followlinks=False, onerror=_raise_walk_error):
        top_path = Path(top)
        rel_dir = top_path.relative_to(src)
        for name in sorted(dirs):
            (dst / rel_dir / name).mkdir(parents=True, exist_ok=True)
        for name in sorted(files):
            if rel_dir == Path(".") and skip_root_names and name in skip_root_names:
                continue
            shutil.copyfile(top_path / name, dst / rel_dir / name)


def _anchored(zf: zipfile.ZipFile, manifest: bytes, member: str) -> bytes:
    """Return `member` bytes from `zf` ONLY if `manifest` has exactly one line for `member` whose SHA-256 matches."""
    digests = [
        fields[1]
        for fields in (line.split(" ", 2) for line in manifest.decode("utf-8", errors="replace").split("\n"))
        if len(fields) == 3 and fields[2] == member
    ]
    try:
        data = zf.read(member)
    except KeyError:
        data = None
    if len(digests) != 1 or data is None or hashlib.sha256(data).hexdigest() != digests[0]:
        raise ValueError(
            f"release {member!r} SHA-256 does not match MANIFEST: the archive was changed after the release was made"
        )
    return data


def _extract_verified_release(releases_volume: Path, base_release: str, dest: Path) -> Path:
    """Verify `sha256(MANIFEST) == base_release` AND `ops/cap_kit_ops/changes.py` against MANIFEST before extracting."""
    release_dir = _check_contained(releases_volume, releases_volume / base_release, "release_dir")
    if not release_dir.is_dir():
        raise ValueError(f"release directory not found: {release_dir}")
    zips = sorted(p for p in release_dir.glob("cap-kit-*.zip") if not p.is_symlink() and p.is_file())
    if len(zips) != 1:
        raise ValueError(f"expected exactly 1 cap-kit-*.zip in {release_dir}, found {len(zips)}")
    zip_path = _check_contained(release_dir, zips[0], "release_zip")

    required_members = ("MANIFEST", "ops/cap_kit_ops/changes.py")
    with zipfile.ZipFile(zip_path, "r") as zf:
        infos = {info.filename: info for info in zf.infolist()}
        for member in required_members:
            info = infos.get(member)
            if info is None:
                raise ValueError(f"release zip {zip_path.name} missing required entry {member!r}")
            # Reject symlinks stored in zip (unix mode 0120000).
            if ((info.external_attr >> 16) & 0o170000) == 0o120000:
                raise ValueError(f"release zip {zip_path.name} entry {member!r} is a symlink")
        manifest_bytes = zf.read("MANIFEST")
        actual_sha = hashlib.sha256(manifest_bytes).hexdigest()
        if actual_sha != base_release:
            raise ValueError(
                f"release MANIFEST SHA-256 mismatch: expected {base_release}, got {actual_sha}"
            )
        changes_bytes = _anchored(zf, manifest_bytes, "ops/cap_kit_ops/changes.py")

    dest.mkdir(parents=True, exist_ok=True)
    (dest / "MANIFEST").write_bytes(manifest_bytes)
    changes_dst = dest / "ops" / "cap_kit_ops" / "changes.py"
    changes_dst.parent.mkdir(parents=True, exist_ok=True)
    changes_dst.write_bytes(changes_bytes)
    return dest


def _resolve_installed_dir(
    *,
    releases_volume: Path,
    inputs_volume: Path,
    env: str,
    installed_digest: str,
    tmp_root: Path,
) -> Path:
    """Resolve and validate the installed inputs directory (staging v0 config/<env> under `config/<env>/` if digest is empty)."""
    if installed_digest:
        installed = _check_contained(inputs_volume, inputs_volume / env / installed_digest, "installed_dir")
        _check_tree_no_symlinks_and_bounds(installed, "installed_dir")
        return installed

    v0_src = _check_contained(releases_volume, releases_volume / "config" / env, "v0_config_dir")
    _check_tree_no_symlinks_and_bounds(v0_src, "v0_config_dir")
    staged = tmp_root / "v0_installed"
    _copy_no_symlinks(v0_src, staged / "config" / env)
    return staged


def _verify_baseline_eligibility(
    run_ids: set[str],
    *,
    trials_table: str = "",
    integrity_table: str = "",
    gate_results_table: str = "",
    review_dataset: str = "",
    code_dir: str = "",
    baseline_validator: Callable[[set[str]], None] | None = None,
) -> None:
    """Enforce gate.py's exact baseline eligibility rule (canary passes, hacked trials, incomplete verdicts, missing trials)."""
    if baseline_validator is not None:
        baseline_validator(run_ids)
        return
    for flag, value in (
        ("--trials-table", trials_table),
        ("--integrity-table", integrity_table),
        ("--gate-results-table", gate_results_table),
        ("--review-dataset", review_dataset),
    ):
        if not value:
            raise ValueError(f"promote_baseline requires {flag} to verify baseline eligibility via gate.py")
    _ensure_harbor_path()
    import gate
    from pyspark.sql import SparkSession
    from pyspark.sql import functions as F

    spark = SparkSession.builder.getOrCreate()
    resolved_code_dir = code_dir or str(Path(__file__).resolve().parent.parent)
    gate.check_accepted_runs_spark(
        spark,
        F,
        run_ids,
        trials_table=trials_table,
        integrity_table=integrity_table,
        review_dataset=review_dataset,
        code_dir=resolved_code_dir,
        gate_results_table=gate_results_table,
    )


def _run_promote_baseline(
    *,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str | None,
    note: str,
    run_id: str,
    accepted_on: str,
    reason: str,
    by: str,
    trials_table: str = "",
    integrity_table: str = "",
    gate_results_table: str = "",
    review_dataset: str = "",
    code_dir: str = "",
    baseline_validator: Callable[[set[str]], None] | None = None,
) -> dict[str, Any]:
    _ensure_harbor_path()
    import gate
    import yaml
    from cap_harbor import plain_yaml

    with tempfile.TemporaryDirectory(prefix="cap-promote-") as tmp:
        edited = Path(tmp) / "edited"
        _copy_no_symlinks(installed, edited, skip_root_names={"INPUTS"})

        accepted_path = edited / "evals" / "harbor" / "envs" / env / "accepted.yaml"
        accepted_path.parent.mkdir(parents=True, exist_ok=True)
        existing = gate.load_accepted(accepted_path if accepted_path.is_file() else None)
        if any(entry.get("run_id") == run_id for entry in existing):
            raise ValueError(f"run_id {run_id!r} is already present in accepted.yaml")

        # Enforce gate.py's exact baseline eligibility rule BEFORE drafting anything into cap_ops/changes.
        _verify_baseline_eligibility(
            {run_id},
            trials_table=trials_table,
            integrity_table=integrity_table,
            gate_results_table=gate_results_table,
            review_dataset=review_dataset,
            code_dir=code_dir,
            baseline_validator=baseline_validator,
        )

        new_entry: dict[str, str] = {
            "run_id": str(run_id),
            "accepted_on": str(accepted_on),
            "reason": str(reason),
        }
        if by:
            new_entry["by"] = str(by)

        updated = [*existing, new_entry]
        # Render with double-quoted strings so accepted_on (YYYY-MM-DD) and free-text fields stay plain YAML.
        lines: list[str] = []
        for entry in updated:
            lines.append(f"- run_id: {json.dumps(str(entry['run_id']))}")
            lines.append(f"  accepted_on: {json.dumps(str(entry['accepted_on']))}")
            if entry.get("by"):
                lines.append(f"  by: {json.dumps(str(entry['by']))}")
            lines.append(f"  reason: {json.dumps(str(entry['reason']))}")
        rendered = "\n".join(lines) + "\n"

        if problems := plain_yaml.problems(rendered):
            raise ValueError(f"rendered accepted.yaml is not plain YAML: {'; '.join(problems)}")
        # Also confirm PyYAML parses it identically.
        yaml.safe_load(rendered)
        accepted_path.write_text(rendered, encoding="utf-8")
        gate.load_accepted(accepted_path)

        _check_tree_no_symlinks_and_bounds(edited, "edited_tree")

        changes_py = release / "ops" / "cap_kit_ops" / "changes.py"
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


def draft_change(
    *,
    action: str,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str = "",
    note: str = "",
    releases_volume: Path,
    inputs_volume: Path,
    changes_volume: Path,
    sessions_volume: Path | None = None,
    primary_example_id: str = "",
    gen_id: str = "",
    task_repo: str = "custom",
    task_slug: str = "",
    suite_name: str = "own-work",
    work_type: str = "",
    margin: str = "0.10",
    run_id: str = "",
    accepted_on: str = "",
    reason: str = "",
    by: str = "",
    trials_table: str = "",
    integrity_table: str = "",
    gate_results_table: str = "",
    review_dataset: str = "",
    code_dir: str = "",
    baseline_validator: Callable[[set[str]], None] | None = None,
) -> dict[str, Any]:
    """Validate all parameters, verify release zip, enforce bounds/containment, and draft the change set."""
    if action not in ACTIONS:
        raise ValueError(f"invalid action {action!r}: expected one of {ACTIONS}")
    _check_regex(ENV_RE, env, "env")
    _check_regex(CHANGE_ID_RE, change_id, "change_id")
    _check_regex(SHA256_RE, base_release, "base_release")
    _check_regex(SHA256_RE, installed_digest, "installed_digest", allow_empty=True)
    clean_note = _sanitize_audit_text(note, "note")

    # Validate action-specific parameters before touching any volume/release on disk.
    checked_margin = 0.10
    checked_date = ""
    clean_reason = ""
    clean_by = ""
    if action == "adopt":
        if sessions_volume is None:
            raise ValueError("sessions_volume is required for action='adopt'")
        _check_regex(SAFE_ID_RE, primary_example_id, "primary_example_id")
        _check_regex(SAFE_ID_RE, gen_id, "gen_id")
        _check_regex(SAFE_ID_RE, task_repo, "task_repo")
        _check_regex(SAFE_ID_RE, task_slug, "task_slug")
        _check_regex(SAFE_ID_RE, suite_name, "suite_name")
        _check_regex(WORK_TYPE_RE, work_type, "work_type")
        checked_margin = _check_margin(margin)
    else:
        _check_regex(RUN_ID_RE, run_id, "run_id")
        checked_date = _check_date(accepted_on)
        clean_reason = _sanitize_audit_text(reason, "reason", required=True)
        clean_by = _sanitize_audit_text(by, "by")

    # Fail closed if destination or partial folder already exists (never overwrite).
    if changes_volume.is_symlink() or not changes_volume.is_dir():
        raise ValueError(f"changes_volume must be a non-symlink directory: {changes_volume}")
    out_dir = _check_contained(changes_volume, changes_volume / change_id, "out_dir")
    partial_dir = _check_contained(changes_volume, changes_volume / f"{change_id}.partial", "partial_dir")
    if out_dir.exists() or out_dir.is_symlink():
        raise ValueError(f"change destination already exists: {out_dir}")
    if partial_dir.exists() or partial_dir.is_symlink():
        raise ValueError(f"partial change destination already exists: {partial_dir}")

    with tempfile.TemporaryDirectory(prefix="cap-draft-change-") as tmp:
        tmp_path = Path(tmp)
        release_dir = _extract_verified_release(releases_volume, base_release, tmp_path / "release")
        installed_dir = _resolve_installed_dir(
            releases_volume=releases_volume,
            inputs_volume=inputs_volume,
            env=env,
            installed_digest=installed_digest,
            tmp_root=tmp_path,
        )

        if action == "adopt":
            assert sessions_volume is not None
            if sessions_volume.is_symlink() or not sessions_volume.is_dir():
                raise ValueError(f"sessions_volume must be a non-symlink directory: {sessions_volume}")
            gen_dir = _check_contained(
                sessions_volume,
                sessions_volume / primary_example_id / "generated" / gen_id,
                "gen_dir",
            )
            _check_tree_no_symlinks_and_bounds(gen_dir, "gen_dir")

            _ensure_harbor_path()
            from cap_harbor import adopt_benchmark

            summary = adopt_benchmark.adopt_benchmark(
                gen_dir=gen_dir,
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                task_repo=task_repo,
                task_slug=task_slug,
                suite_name=suite_name,
                work_type=work_type,
                margin=checked_margin,
                installed_digest=installed_digest or None,
                note=clean_note,
            )
        else:
            summary = _run_promote_baseline(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest or None,
                note=clean_note,
                run_id=run_id,
                accepted_on=checked_date,
                reason=clean_reason,
                by=clean_by,
                trials_table=trials_table,
                integrity_table=integrity_table,
                gate_results_table=gate_results_table,
                review_dataset=review_dataset,
                code_dir=code_dir,
                baseline_validator=baseline_validator,
            )

    return {
        "step": "draft",
        "ok": True,
        "action": action,
        "id": summary["id"],
        "env": summary["env"],
        "base": summary["base"],
        "tree": summary["tree"],
        "files": summary["files"],
        "change_url": f"/change-sets/{summary['id']}",
    }


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Deterministic change-set drafter for cap-draft-change.")
    p.add_argument("--env", required=True)
    p.add_argument("--releases-volume", required=True, type=Path)
    p.add_argument("--inputs-volume", required=True, type=Path)
    p.add_argument("--changes-volume", required=True, type=Path)
    p.add_argument("--sessions-volume", type=Path, default=None)
    p.add_argument("--action", required=True)
    p.add_argument("--change-id", required=True)
    p.add_argument("--base-release", required=True)
    p.add_argument("--installed-digest", default="")
    p.add_argument("--note", default="")
    # adopt parameters
    p.add_argument("--primary-example-id", default="")
    p.add_argument("--gen-id", default="")
    p.add_argument("--task-repo", default="custom")
    p.add_argument("--task-slug", default="")
    p.add_argument("--suite-name", default="own-work")
    p.add_argument("--work-type", default="")
    p.add_argument("--margin", default="0.10")
    # promote_baseline parameters
    p.add_argument("--run-id", default="")
    p.add_argument("--accepted-on", default="")
    p.add_argument("--reason", default="")
    p.add_argument("--by", default="")
    p.add_argument("--trials-table", default="")
    p.add_argument("--integrity-table", default="")
    p.add_argument("--gate-results-table", default="")
    p.add_argument("--review-dataset", default="")
    p.add_argument("--code-dir", default="")
    return p


def main(argv: list[str] | None = None) -> None:
    a = build_parser().parse_args(argv)
    try:
        result = draft_change(
            action=a.action,
            env=a.env,
            change_id=a.change_id,
            base_release=a.base_release,
            installed_digest=a.installed_digest,
            note=a.note,
            releases_volume=a.releases_volume,
            inputs_volume=a.inputs_volume,
            changes_volume=a.changes_volume,
            sessions_volume=a.sessions_volume,
            primary_example_id=a.primary_example_id,
            gen_id=a.gen_id,
            task_repo=a.task_repo,
            task_slug=a.task_slug,
            suite_name=a.suite_name,
            work_type=a.work_type,
            margin=a.margin,
            run_id=a.run_id,
            accepted_on=a.accepted_on,
            reason=a.reason,
            by=a.by,
            trials_table=a.trials_table,
            integrity_table=a.integrity_table,
            gate_results_table=a.gate_results_table,
            review_dataset=a.review_dataset,
            code_dir=a.code_dir,
        )
    except Exception as exc:
        print(json.dumps({"step": "refused", "ok": False, "reason": str(exc)}, sort_keys=True))
        raise
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
