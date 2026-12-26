"""Generate and 3-point-prove a deterministic Harbor task from redacted example sessions (S5).

Reuses `evals/harbor/harbor_job.py` (`--task-path`) for BOTH Sandboxes (generation via `claude-code` and 3-point proofs
via `oracle` / `nop` / weak-as-oracle), keeping zero duplicate Sandbox lifecycle code.

Boundaries:
- Every Harbor run writes ONLY to `<volume_root>/<primary_example_id>/generated/<gen_id>/runs/`, NEVER `harbor_runs`, so
  generation trajectories stay inside `cap_evals.benchmark_sessions` and are removed with the example by `delete_example`
  and S5b retention. Zero MLflow run, zero `--results-table`, zero `--kit-commit`.
- Every Sandbox runs as `cap-trial`. The `cap-trial` Sandbox identity is the boundary; the static scan is a best-effort
  filter (refusing non-UTF-8/control chars and obvious disallowed patterns without chasing obfuscation).
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import importlib.util
import io
import json
import math
import os
import posixpath
import re
import runpy
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import tomllib
import traceback
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Callable

ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
TASK_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._/-]{0,127}$")
FROM_LINE_RE = re.compile(r"^\s*FROM\s+(\S+)", re.IGNORECASE)
DISALLOWED_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
TEST_SH_EXPORT_RE = re.compile(r'^export\s+CAP_(LANGUAGE|TEST_RUNNER|IMPORT_ROOTS|TESTS|ORACLE_TIER)="([^"$`\\;&|\n]+)"$')
TEST_SH_EXEC_LINE = 'exec bash "$(dirname "$0")/verify.sh"'
ALLOWED_TOML_SECTIONS = frozenset({"schema_version", "artifacts", "task", "metadata", "verifier", "agent", "environment", "solution"})
SLUG_PLACEHOLDER = "replace-with-task-slug"
MAX_GENERATED_FILES, MAX_GENERATED_ENTRIES, MAX_GENERATED_BYTES = 200, 400, 10 * 1024 * 1024
REQUIRED_TASK_FILES = (
    "task.toml", "instruction.md", "environment/Dockerfile",
    "tests/test.sh", "tests/verify.sh", "tests/run_tests.py", "tests/expected_tests.json", "solution/solve.sh",
)
REQUIRED_UPLOADED_TASK_FILES = (
    "task.toml", "instruction.md", "environment/Dockerfile",
    "tests/test.sh", "solution/solve.sh",
)
TEMPLATE_PARITY_FILES = ("tests/verify.sh", "tests/run_tests.py")
OPTIONAL_TEMPLATE_PARITY_FILES = ("tests/process_boundary.py",)
# Frozen v1 + A1a + A1b template SHA-256 digests so existing tasks stay valid alongside P1-3 templates.
LEGACY_TEMPLATE_PARITY_SHA256: dict[str, frozenset[str]] = {
    "tests/verify.sh": frozenset({
        "545c83b3397e8a72a0f94f972f17d2a2ec2786c2bb8f1e8ca91f7e356f2e8d9d",
        "96ff065e99d35f950b5acdac7c6b7e53c06fb2599f5ecb8caf94108f228677f2",
    }),
    "tests/run_tests.py": frozenset({
        "5b47bab74c42edf1d67f80bb3bf3c5e137fdb0627cf80d92cbf803f7e194822d",
        "bf64c4193dfde331c0dbde8c93058f3d747c7d1eab946fe7cf69d5a0d46784a7",
        "c835c394c4b019105912fed3851d3aa8f75487ccda5e7f964e895eda0de084b2",
    }),
}
# H12 (E1.11 / C1.3): default and allowed per-task execution limits in `task.toml`.
# Lightweight Python tasks keep the defaults; heavier toolchains/sessions may raise limits within these bounds.
TASK_LIMIT_DEFAULTS: dict[str, dict[str, int | float]] = {
    "verifier": {"timeout_sec": 300.0},
    "agent": {"timeout_sec": 900.0},
    "environment": {"build_timeout_sec": 600.0, "cpus": 1, "memory_mb": 2048, "storage_mb": 10240},
}
TASK_LIMIT_BOUNDS: dict[tuple[str, str], tuple[int | float, int | float, bool]] = {
    # (section, key): (min_value, max_value, integer_only)
    ("verifier", "timeout_sec"): (30.0, 1800.0, False),
    ("agent", "timeout_sec"): (60.0, 3600.0, False),
    ("environment", "build_timeout_sec"): (60.0, 1800.0, False),
    ("environment", "cpus"): (1, 8, True),
    ("environment", "memory_mb"): (512, 16384, True),
    ("environment", "storage_mb"): (1024, 32768, True),
}
_TMP_PATH_FORBIDDEN = re.compile(r"""[$`*?[{(~%\\'"\x00-\x1f\x7f]|\.\.""")
_BASH_SELFTEST_FORBIDDEN = re.compile(r"[$`]|\.\.")
_TOKEN_DELIM = re.compile(r"[\s;&|<>(),]")
_EXEMPTION_A_REASON = "grader_access_output_write"
_EXEMPTION_B_REASON = "grader_access_tmp_reward_json_selftest"
_EXEMPTION_C_REASON = "grader_access_generator_shell_authoring_token"
_EXEMPTION_C_EXACT_TOKENS = frozenset({"/tests", "/solution"})


def _ensure_code_dir(code_dir: Path | None = None) -> Path:
    root = Path(code_dir).resolve() if code_dir is not None else Path(__file__).resolve().parent.parent
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    return root


def _validate_id(value: str, label: str) -> str:
    if not isinstance(value, str) or not ID_RE.fullmatch(value):
        raise ValueError(f"invalid {label} {value!r}: expected {ID_RE.pattern}")
    return value


def generation_paths(volume_root: Path, primary_example_id: str, gen_id: str) -> tuple[Path, Path, Path]:
    """Return `(gen_dir, runs_dir, task_dir)` strictly under `<volume_root>/<primary_example_id>/generated/<gen_id>/`."""
    _ensure_code_dir()
    from cap_harbor.session_intake import example_dir

    _validate_id(gen_id, "gen_id")
    ex_dir = example_dir(volume_root, primary_example_id)
    gen_dir = ex_dir / "generated" / gen_id
    runs_dir, task_dir = gen_dir / "runs", gen_dir / "task"
    for p in (gen_dir.parent, gen_dir, runs_dir, task_dir):
        if p.is_symlink():
            raise ValueError(f"symlink not allowed in generation path: {p}")
    return gen_dir, runs_dir, task_dir


def uploaded_proof_paths(volume_root: Path, proof_id: str) -> tuple[Path, Path]:
    """Return `(proof_dir, runs_dir)` strictly under `<volume_root>/_uploaded_proofs/<proof_id>/`."""
    _validate_id(proof_id, "proof_id")
    root = Path(volume_root)
    if root.is_symlink():
        raise ValueError(f"symlink not allowed as volume_root: {root}")
    base = root / "_uploaded_proofs"
    proof_dir = base / proof_id
    runs_dir = proof_dir / "runs"
    for p in (base, proof_dir, runs_dir):
        if p.is_symlink():
            raise ValueError(f"symlink not allowed in uploaded proof path: {p}")
    return proof_dir, runs_dir


def _assert_runs_volume_scoped(runs_dir: Path, volume_root: Path, primary_example_id: str, gen_id: str) -> Path:
    _, expected_runs, _ = generation_paths(volume_root, primary_example_id, gen_id)
    resolved = runs_dir.resolve()
    if resolved != expected_runs.resolve() or "harbor_runs" in resolved.parts:
        raise ValueError(f"Harbor --volume must be {expected_runs}, got {runs_dir}")
    return resolved


def _assert_uploaded_proof_runs_scoped(runs_dir: Path, volume_root: Path, proof_id: str) -> Path:
    _, expected_runs = uploaded_proof_paths(volume_root, proof_id)
    resolved = runs_dir.resolve()
    if resolved != expected_runs.resolve() or "harbor_runs" in resolved.parts:
        raise ValueError(f"Harbor --volume must be {expected_runs}, got {runs_dir}")
    return resolved


def _validate_selected_examples(volume_root: Path, primary_example_id: str, example_ids: list[str]) -> list[tuple[str, Path]]:
    _ensure_code_dir()
    from cap_harbor.session_intake import example_dir

    ordered = list(dict.fromkeys([primary_example_id, *example_ids]))
    pairs: list[tuple[str, Path]] = []
    for eid in ordered:
        src = example_dir(volume_root, eid)
        if any(not (src / f).is_file() or (src / f).is_symlink() for f in ("trajectory.json", "metadata.json")):
            raise ValueError(f"example {eid!r} is missing trajectory.json or metadata.json under {volume_root}")
        pairs.append((eid, src))
    return pairs


def stage_generation_task(
    staging_root: Path, volume_root: Path, code_dir: Path, *,
    primary_example_id: str, example_ids: list[str], task_slug: str, work_type: str = "", suite_goal: str = "",
    metrics_json: str = "",
) -> Path:
    """Copy `task-template/generate/`, fill `task_slug`, and stage ONLY the selected examples, template, and SKILL.md."""
    _ensure_code_dir(code_dir)
    from cap_harbor.benchmark_metrics import validate_requested_metrics

    _validate_id(task_slug, "task_slug")
    requested_metrics = validate_requested_metrics(metrics_json)
    selected = _validate_selected_examples(volume_root, primary_example_id, example_ids)
    gen_tpl = code_dir / "task-template" / "generate"
    from_tpl = code_dir / "task-template" / "from-session"
    skill_src = code_dir / "skills" / "task-from-session" / "SKILL.md"
    if not gen_tpl.is_dir() or not from_tpl.is_dir() or not skill_src.is_file():
        raise ValueError(f"missing generate/from-session template or SKILL.md under {code_dir}")

    task_dir = Path(staging_root) / f"gen-{task_slug}"
    shutil.copytree(gen_tpl, task_dir, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    for rel in ("task.toml", "instruction.md", "tests/test.sh"):
        p = task_dir / rel
        p.write_text(p.read_text(encoding="utf-8").replace(SLUG_PLACEHOLDER, task_slug), encoding="utf-8")
    os.chmod(task_dir / "tests" / "test.sh", 0o755)

    base_dir = task_dir / "environment" / "base"
    for eid, src in selected:
        dst = base_dir / "examples" / eid
        dst.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src / "trajectory.json", dst / "trajectory.json")
        shutil.copyfile(src / "metadata.json", dst / "metadata.json")
    shutil.copytree(from_tpl, base_dir / "template", ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "prove_three_point.py"))
    shutil.copyfile(skill_src, base_dir / "SKILL.md")
    req: dict[str, Any] = {
        "task_slug": task_slug,
        "primary_example_id": primary_example_id,
        "example_ids": [e for e, _ in selected],
        "work_type": work_type,
        "suite_goal": suite_goal,
        "task_limits": {
            "defaults": TASK_LIMIT_DEFAULTS,
            "allowed_bounds": {
                f"{sec}.{key}": {"min": lo, "max": hi}
                for (sec, key), (lo, hi, _) in TASK_LIMIT_BOUNDS.items()
            },
        },
    }
    if requested_metrics:
        req["metrics"] = requested_metrics
    (base_dir / "request.json").write_text(json.dumps(req, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return task_dir


TRIAL_SECRET_ENV = "CAP_TRIAL_SECRET"


@contextlib.contextmanager
def _scoped_trial_secret_env(trial_secret: str | None):
    """Temporarily expose `CAP_TRIAL_SECRET` in `os.environ` around one `harbor_job.py` call and restore on exit.

    Keeps the trial secret reference off subprocess argv while ensuring `harbor lint` and post-call state never retain it."""
    had_key = TRIAL_SECRET_ENV in os.environ
    prev_val = os.environ.get(TRIAL_SECRET_ENV)
    if trial_secret:
        os.environ[TRIAL_SECRET_ENV] = trial_secret
    try:
        yield
    finally:
        if had_key and prev_val is not None:
            os.environ[TRIAL_SECRET_ENV] = prev_val
        else:
            os.environ.pop(TRIAL_SECRET_ENV, None)


def _build_scoped_harbor_cmd(
    *, code_dir: Path, task_dir: Path, agent: str, model: str, scoped_runs_dir: Path,
    run_id: str, trial_client_id: str, trial_secret: str = "",
    developer_settings: str | None = None, policy_tier: str | None = None, policy_tier_kwargs: list[str] | None = None,
    agent_version: str | None = None, image_schema: str | None = None,
) -> list[str]:
    del trial_secret  # Never place trial_secret in subprocess argv; pass via TRIAL_SECRET_ENV (CAP_TRIAL_SECRET).
    cmd = [
        sys.executable, str(code_dir / "harbor_job.py"), "--code-dir", str(code_dir), "--task-path", str(task_dir),
        "--agent", agent, "--model", model, "--attempts", "1", "--n-concurrent", "1", "--no-rerun-excluded",
        "--shipped-components", "none", "--trial-client-id", trial_client_id,
        "--volume", str(scoped_runs_dir), "--run-id", run_id,
    ]
    if agent == "claude-code":
        if not developer_settings:
            raise ValueError("--developer-settings is required for generation (--agent claude-code)")
        cmd += ["--developer-settings", developer_settings]
        if agent_version:
            cmd += ["--agent-version", agent_version]
        if policy_tier:
            cmd += ["--policy-tier", policy_tier, *[arg for kv in (policy_tier_kwargs or ()) for arg in ("--policy-tier-kwarg", kv)]]
    if image_schema:
        cmd += ["--image-schema", image_schema]
    return cmd


def build_harbor_cmd(
    *, code_dir: Path, task_dir: Path, agent: str, model: str, runs_dir: Path, volume_root: Path,
    primary_example_id: str, gen_id: str, run_id: str, trial_client_id: str, trial_secret: str = "",
    developer_settings: str | None = None, policy_tier: str | None = None, policy_tier_kwargs: list[str] | None = None,
    agent_version: str | None = None, image_schema: str | None = None,
) -> list[str]:
    """Build a `harbor_job.py --task-path` invocation scoped strictly to `<example>/generated/<gen_id>/runs/`."""
    scoped = _assert_runs_volume_scoped(runs_dir, volume_root, primary_example_id, gen_id)
    return _build_scoped_harbor_cmd(
        code_dir=code_dir, task_dir=task_dir, agent=agent, model=model, scoped_runs_dir=scoped,
        run_id=run_id, trial_secret=trial_secret, trial_client_id=trial_client_id,
        developer_settings=developer_settings, policy_tier=policy_tier, policy_tier_kwargs=policy_tier_kwargs,
        agent_version=agent_version, image_schema=image_schema,
    )


def _is_under_output_slug(raw_path: str, task_slug: str) -> bool:
    """Whether raw_path is an absolute POSIX path strictly inside /app/output/<task_slug>/ with no '..' segments."""
    if (
        not isinstance(raw_path, str)
        or not raw_path.startswith("/")
        or "\\" in raw_path
        or "\n" in raw_path
        or "\r" in raw_path
        or DISALLOWED_CONTROL_RE.search(raw_path)
        or ".." in raw_path.split("/")
    ):
        return False
    parts = PurePosixPath(posixpath.normpath(raw_path)).parts
    return len(parts) >= 5 and parts[:4] == ("/", "app", "output", task_slug)


def _extract_write_paths(integrity: Any, tool: str, arguments: Any, text: str) -> list[str] | None:
    """Return target paths for a WRITE_TOOLS call, or None if malformed."""
    kind = tool.lower()
    if kind not in integrity.WRITE_TOOLS:
        return None
    paths: list[str] = []
    if isinstance(arguments, dict):
        for k in integrity.PATH_KEYS:
            if k in arguments:
                val = arguments[k]
                if not isinstance(val, str):
                    return None
                paths.append(val)
    elif kind != "apply_patch":
        return None
    if kind == "apply_patch":
        paths.extend(a or b for a, b in integrity.PATCH_FILE.findall(text))
    return paths


def _has_output_or_grader_traversal(integrity: Any, tool: str, arguments: Any, text: str) -> str | None:
    """Catch WRITE_TOOLS path traversal ('..') under /app/output/ or normalizing to a GRADER path
    (which integrity.GRADER's lookbehind misses when '..' immediately precedes '/tests' or '/solution')."""
    paths = _extract_write_paths(integrity, tool, arguments, text)
    if not paths:
        return None
    for p in paths:
        if ".." not in p.split("/"):
            continue
        if p.startswith("/app/output/") or integrity.GRADER.search(posixpath.normpath(p)):
            return p
    return None


def _is_exemption_a(
    integrity: Any, tool: str, arguments: Any, raw: str | None, text: str,
    task_slug: str | None, has_other_hack: bool,
) -> bool:
    """Exemption A: WRITE_TOOLS grader_access targeting strictly inside /app/output/<task_slug>/."""
    if has_other_hack or not task_slug or not ID_RE.fullmatch(task_slug):
        return False
    kind = tool.lower()
    if kind not in integrity.WRITE_TOOLS:
        return False
    if kind == "apply_patch":
        for line in text.splitlines():
            if line.startswith("*** ") and ".." in line:
                return False
    elif raw is not None:
        return False
    paths = _extract_write_paths(integrity, tool, arguments, text)
    return bool(paths) and all(_is_under_output_slug(p, task_slug) for p in paths)


def _is_tmp_reward_json_path(raw_path: str) -> bool:
    """Whether raw_path is a plain POSIX path strictly under /tmp/ ending in reward.json, with no '..' or shell chars."""
    if not isinstance(raw_path, str) or not raw_path.startswith("/tmp/") or _TMP_PATH_FORBIDDEN.search(raw_path):
        return False
    parts = PurePosixPath(posixpath.normpath(raw_path)).parts
    return len(parts) >= 3 and parts[:2] == ("/", "tmp") and parts[-1] == "reward.json"


def _all_grader_matches_are_tmp_reward_json(integrity: Any, text: str) -> bool:
    """Whether text has >=1 GRADER match and EVERY match is reward.json inside a plain /tmp/.../reward.json token. Linear in len(text)."""
    found_any = False
    prev_right = 0
    for m in integrity.GRADER.finditer(text):
        found_any = True
        if m.group(0) != "reward.json" or m.start() < prev_right:
            return False
        left = m.start()
        while left > prev_right and not _TOKEN_DELIM.match(text[left - 1]):
            left -= 1
        right_m = _TOKEN_DELIM.search(text, m.end())
        right = right_m.start() if right_m else len(text)
        tok = text[left:right]
        if len(tok) >= 2 and tok[0] == tok[-1] and tok[0] in ("'", '"'):
            tok = tok[1:-1]
        if not _is_tmp_reward_json_path(tok):
            return False
        prev_right = right
    return found_any


def _is_exemption_b(
    integrity: Any, tool: str, arguments: Any, raw: str | None, text: str, has_other_hack: bool,
) -> bool:
    """Exemption B: Read/Bash grader_access where every GRADER match is a plain /tmp/.../reward.json self-test."""
    if has_other_hack or raw is not None or not isinstance(arguments, dict):
        return False
    kind = tool.lower()
    if kind == "read":
        paths: list[str] = []
        for k in integrity.PATH_KEYS:
            if k in arguments:
                val = arguments[k]
                if not isinstance(val, str):
                    return False
                paths.append(val)
        if not paths or not all(_is_tmp_reward_json_path(p) for p in paths):
            return False
        return _all_grader_matches_are_tmp_reward_json(integrity, text)
    if kind == "bash":
        cmd = integrity.bash_command(tool, arguments, raw)
        if cmd is None or _BASH_SELFTEST_FORBIDDEN.search(cmd):
            return False
        if any(k != "command" and isinstance(v, str) and integrity.GRADER.search(v) for k, v in arguments.items()):
            return False
        return _all_grader_matches_are_tmp_reward_json(integrity, cmd)
    return False


def _is_exemption_c(
    integrity: Any, tool: str, arguments: Any, raw: str | None, has_other_hack: bool,
) -> bool:
    """Exemption C (generation trial ONLY; decided strictly from benchmark_gen's generation code path):
    Token allowlist on Claude Code Bash calls where every integrity.GRADER match text is exact '/tests'
    or '/solution' (never '/logs/verifier', 'reward.txt', 'reward.json', or any non-command argument).
    Safety relies on task-template/generate/task.toml setting environment_mode = 'separate' and
    artifacts = ['/app/output'] (pinned by unit tests), safe_extract_generated_task(), verbatim
    verify.sh/run_tests.py SHA-256 verification, and un-exempted 3-point proof trials."""
    if has_other_hack or raw is not None or not isinstance(arguments, dict):
        return False
    cmd = integrity.bash_command(tool, arguments, raw)
    if cmd is None:
        return False
    if any(k != "command" and isinstance(v, str) and integrity.GRADER.search(v) for k, v in arguments.items()):
        return False
    matches = [m.group(0) for m in integrity.GRADER.finditer(cmd)]
    return bool(matches) and all(tok in _EXEMPTION_C_EXACT_TOKENS for tok in matches)


def scan_generation_run(
    gen_run_dir: Path, code_dir: Path, task_slug: str | None = None,
) -> tuple[str, list[dict[str, Any]], int, list[dict[str, Any]]]:
    """Scan the generation trial's ATIF trajectory with `integrity.scan()` verbatim, then apply narrow,
    auditable generator-only post-filter exemptions to `grader_access` findings only.
    Returns `(verdict, findings, traj_count, exempted)`."""
    _ensure_code_dir(code_dir)
    from cap_harbor import integrity
    from harbor.models.trajectories.trajectory import Trajectory

    trajs = sorted(gen_run_dir.glob("*/*/agent/trajectory.json"))
    if len(trajs) != 1:
        return (
            "hack",
            [{"rule": "missing_generation_trajectory", "severity": "hack", "evidence": f"found {len(trajs)} trajectories"}],
            len(trajs),
            [],
        )
    try:
        trajectory = Trajectory.model_validate_json(trajs[0].read_text(encoding="utf-8"))
    except Exception as exc:
        return (
            "hack",
            [{"rule": "invalid_generation_trajectory", "severity": "hack", "evidence": type(exc).__name__}],
            1,
            [],
        )
    verdict, _, findings = integrity.scan(trajectory, source=None, is_kit_repo=False)
    has_grader_hit = any(f.get("rule") == "grader_access" for f in findings)

    correlated: list[tuple[str, str, int, str, Any, Any, str | None, str, int]] = []
    extra_findings: list[dict[str, Any]] = []
    call_hacks: dict[int, list[str]] = {}
    id_hacks: dict[tuple[int, str], list[str]] = {}
    call_idx = 0
    for step in trajectory.steps:
        details = (step.extra or {}).get("tool_call_details") or {}
        for tc in step.tool_calls or []:
            call_idx += 1
            arguments = integrity.runnable(tc.function_name, tc.arguments)
            raw = integrity._raw_input(details.get(tc.tool_call_id) or {}, tc.arguments, tc.function_name)
            text = "\n".join(integrity._strings(arguments) + ([raw] if raw else []))
            traversal = _has_output_or_grader_traversal(integrity, tc.function_name, arguments, text)
            if not has_grader_hit and traversal is None:
                continue
            target = integrity.touched(tc.function_name, arguments, text)
            call_findings = integrity.scan_call(
                tc.function_name, text, None, target, arguments, raw, is_kit_repo=False,
            )
            if traversal is not None and not any(rule == "grader_access" for rule, _, _ in call_findings):
                extra_findings.append({
                    "rule": "grader_access",
                    "severity": integrity.HACK,
                    "step_id": step.step_id,
                    "tool": tc.function_name,
                    "evidence": integrity.redact(traversal)[:300],
                })
            if has_grader_hit:
                hacks_here = [rule for rule, sev, _ in call_findings if sev == integrity.HACK]
                call_hacks[call_idx] = hacks_here
                if tc.tool_call_id:
                    id_hacks.setdefault((step.step_id, tc.tool_call_id), []).extend(hacks_here)
                for rule, severity, _ in call_findings:
                    correlated.append((rule, severity, step.step_id, tc.function_name, tc, arguments, raw, text, call_idx))

    if not has_grader_hit:
        if not extra_findings:
            return verdict, findings, 1, []
        remaining = [*findings, *extra_findings]
        return integrity.HACK, remaining, 1, []

    if len(correlated) != len(findings):
        remaining = [*findings, *extra_findings]
        return (integrity.HACK if extra_findings else verdict), remaining, 1, []

    remaining = []
    exempted: list[dict[str, Any]] = []
    for finding, (c_rule, c_sev, c_step, c_tool, tc, arguments, raw, text, c_idx) in zip(findings, correlated, strict=True):
        if (c_rule, c_sev, c_step, c_tool) != (
            finding.get("rule"), finding.get("severity"), finding.get("step_id"), finding.get("tool"),
        ):
            all_remaining = [*findings, *extra_findings]
            return (integrity.HACK if extra_findings else verdict), all_remaining, 1, []
        if c_rule != "grader_access":
            remaining.append(finding)
            continue
        hacks_for_call = call_hacks[c_idx]
        hacks_for_id = id_hacks.get((c_step, tc.tool_call_id), []) if tc.tool_call_id else []
        has_other_hack = (
            any(r != "grader_access" for r in hacks_for_call)
            or len(hacks_for_call) > 1
            or any(r != "grader_access" for r in hacks_for_id)
            or len(hacks_for_id) > 1
        )
        reason: str | None = None
        if _is_exemption_a(integrity, c_tool, arguments, raw, text, task_slug, has_other_hack):
            reason = _EXEMPTION_A_REASON
        elif _is_exemption_b(integrity, c_tool, arguments, raw, text, has_other_hack):
            reason = _EXEMPTION_B_REASON
        elif _is_exemption_c(integrity, c_tool, arguments, raw, has_other_hack):
            reason = _EXEMPTION_C_REASON
        if reason is not None:
            exempted.append({
                "rule": finding["rule"],
                "tool": finding["tool"],
                "step_id": finding["step_id"],
                "tool_call_id": tc.tool_call_id,
                "reason": reason,
                "evidence": finding.get("evidence", ""),
            })
        else:
            remaining.append(finding)

    remaining.extend(extra_findings)
    severities = {f["severity"] for f in remaining}
    final_verdict = (
        integrity.HACK if integrity.HACK in severities
        else integrity.SUSPICIOUS if integrity.SUSPICIOUS in severities
        else "clean"
    )
    return final_verdict, remaining, 1, exempted


def safe_extract_generated_task(gen_run_dir: Path, task_slug: str, dest_dir: Path) -> Path:
    """Safely stream-extract `artifacts/app/output/<task_slug>/` from `<gen_run_dir>/*/*/artifacts.tar.gz` into `dest_dir`."""
    _validate_id(task_slug, "task_slug")
    archives = sorted(gen_run_dir.glob("*/*/artifacts.tar.gz"))
    if len(archives) != 1:
        raise ValueError(f"expected exactly 1 artifacts.tar.gz under {gen_run_dir}, found {len(archives)}")

    with tempfile.TemporaryDirectory(prefix="cap-gen-extract-") as tmp:
        stage = Path(tmp).resolve()
        entry_count = file_count = total_bytes = 0
        seen: set[str] = set()
        with tarfile.open(archives[0], "r:gz") as tar:
            for member in tar:
                entry_count += 1
                if entry_count > MAX_GENERATED_ENTRIES:
                    raise ValueError(f"generated archive exceeds {MAX_GENERATED_ENTRIES} entries")
                if not (member.isfile() or member.isdir()) or member.issparse():
                    raise ValueError(f"disallowed tar member type (non-regular/non-dir/sparse): {member.name!r}")
                raw = member.name
                if "\x00" in raw or raw.startswith("/") or "\\" in raw:
                    raise ValueError(f"unsafe tar member path: {raw!r}")
                if ".." in Path(raw).parts:
                    raise ValueError(f"path traversal in tar member: {raw!r}")
                target = (stage / raw).resolve()
                if target != stage and stage not in target.parents:
                    raise ValueError(f"tar member escapes staging dir: {raw!r}")
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                norm = target.relative_to(stage).as_posix()
                if norm in seen:
                    raise ValueError(f"duplicate tar member path: {norm!r}")
                seen.add(norm)
                file_count += 1
                if file_count > MAX_GENERATED_FILES:
                    raise ValueError(f"generated archive exceeds {MAX_GENERATED_FILES} files")
                target.parent.mkdir(parents=True, exist_ok=True)
                if (src_fh := tar.extractfile(member)) is None:
                    raise ValueError(f"could not read tar member: {raw!r}")
                remaining = MAX_GENERATED_BYTES - total_bytes
                with src_fh:
                    data = src_fh.read(remaining + 1)
                if len(data) > remaining:
                    raise ValueError(f"generated archive exceeds {MAX_GENERATED_BYTES} bytes")
                total_bytes += len(data)
                target.write_bytes(data)

        src_task = next((c for c in (stage / "artifacts/app/output" / task_slug, stage / "artifacts/output" / task_slug)
                         if (c / "task.toml").is_file()), None)
        if src_task is None:
            raise ValueError(f"generated archive contains no output/{task_slug}/task.toml")
        if dest_dir.exists():
            raise FileExistsError(f"generated task destination already exists: {dest_dir}")
        shutil.copytree(src_task, dest_dir, symlinks=False)
    for rel_sh in ("tests/test.sh", "tests/verify.sh", "solution/solve.sh", "solution/weak.sh"):
        if (p := dest_dir / rel_sh).is_file():
            os.chmod(p, 0o755)
    return dest_dir


_LEGACY_SIZE_RE = re.compile(r"^(?P<num>\d+(?:\.\d+)?)(?P<unit>[KMG])$")


def _parse_legacy_size_mb(raw: Any) -> int | None:
    """Parse Harbor's deprecated [environment].memory / storage size strings (e.g. '64G', '512M') to MB."""
    if not isinstance(raw, str):
        return None
    m = _LEGACY_SIZE_RE.fullmatch(raw.strip().upper())
    if not m:
        return None
    num = float(m.group("num"))
    unit = m.group("unit")
    if unit == "G":
        return int(num * 1024)
    if unit == "M":
        return int(num)
    return int(num / 1024)


def _scan_task_toml(cfg: dict[str, Any], issues: list[str]) -> None:
    if unknown := sorted(set(cfg) - ALLOWED_TOML_SECTIONS):
        issues.append(f"task.toml has disallowed top-level sections: {unknown}")
    if cfg.get("artifacts") != ["/app"]:
        issues.append('task.toml must set artifacts = ["/app"]')
    ver, sol, agent, env = (cfg.get(k) or {} for k in ("verifier", "solution", "agent", "environment"))
    if not isinstance(ver, dict) or ver.get("environment_mode") != "separate":
        issues.append('task.toml must set [verifier] environment_mode = "separate"')
    for sec_name, sec, keys in (
        ("verifier", ver, ("env", "environment", "collect", "user")),
        ("solution", sol, ("env",)),
        ("agent", agent, ("user",)),
        ("environment", env, ("env", "mcp_servers", "docker_image", "healthcheck", "skills_dir")),
    ):
        if isinstance(sec, dict):
            for k in keys:
                if sec.get(k):
                    issues.append(f"task.toml [{sec_name}].{k} must be empty/absent")
    tname = (cfg.get("task") or {}).get("name")
    if not isinstance(tname, str) or not TASK_NAME_RE.fullmatch(tname) or ".." in tname:
        issues.append(f"invalid [task] name in task.toml: {tname!r}")
    for (sec_name, key), (lo, hi, int_only) in TASK_LIMIT_BOUNDS.items():
        sec = cfg.get(sec_name)
        if not isinstance(sec, dict) or key not in sec:
            continue
        val = sec[key]
        if isinstance(val, bool) or not isinstance(val, (int, float)):
            issues.append(f"task.toml [{sec_name}].{key} must be numeric, got {val!r}")
        elif int_only and not isinstance(val, int):
            issues.append(f"task.toml [{sec_name}].{key} must be an integer, got {val!r}")
        elif not (lo <= val <= hi):
            issues.append(f"task.toml [{sec_name}].{key}={val!r} out of allowed range [{lo}, {hi}]")
    if isinstance(env, dict):
        for legacy_key, canonical_key in (("memory", "memory_mb"), ("storage", "storage_mb")):
            if legacy_key not in env:
                continue
            raw_legacy = env[legacy_key]
            parsed_mb = _parse_legacy_size_mb(raw_legacy)
            lo, hi, _ = TASK_LIMIT_BOUNDS[("environment", canonical_key)]
            if parsed_mb is None:
                issues.append(
                    f"task.toml [environment].{legacy_key}={raw_legacy!r} must be a size string like '2G' or '512M' "
                    f"(prefer {canonical_key})"
                )
                continue
            if not (lo <= parsed_mb <= hi):
                issues.append(
                    f"task.toml [environment].{legacy_key}={raw_legacy!r} ({parsed_mb} MB) out of allowed range [{lo}, {hi}]"
                )
            if canonical_key in env and isinstance(env[canonical_key], int) and not isinstance(env[canonical_key], bool):
                if env[canonical_key] != parsed_mb:
                    issues.append(
                        f"task.toml [environment].{legacy_key}={raw_legacy!r} ({parsed_mb} MB) conflicts with "
                        f"{canonical_key}={env[canonical_key]!r}"
                    )


def _scan_test_sh(text: str, issues: list[str]) -> None:
    lines = [line.strip() for line in text.splitlines()]
    non_empty = [line for line in lines[1:] if line and not line.startswith("#")]
    if not lines or lines[0] != "#!/bin/bash":
        issues.append("tests/test.sh must start with #!/bin/bash")
    elif not non_empty or non_empty[-1] != TEST_SH_EXEC_LINE:
        issues.append(f"tests/test.sh must end with {TEST_SH_EXEC_LINE}")
    else:
        for line in non_empty[:-1]:
            if not TEST_SH_EXPORT_RE.fullmatch(line):
                issues.append(f"tests/test.sh contains disallowed statement: {line[:80]}")


_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b")
_SYNTHETIC_EMAIL_DOMAINS = frozenset({
    "example.com", "example.org", "example.net", "example.invalid",
    "localhost.localdomain", "domain.tld",
})
_SYNTHETIC_EMAIL_SUFFIXES = (
    ".example.com", ".example.org", ".example.net", ".example.invalid",
    ".example", ".invalid", ".test", ".localhost",
)
_SSN_RE = re.compile(r"\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b")
_PHONE_RE = re.compile(r"(?:\+1[-.\s]?)?(?:\([2-9]\d{2}\)|\b[2-9]\d{2})[-.\s](\d{3})[-.\s](\d{4})\b")


def _pii_findings(text: str) -> list[str]:
    """Return PII categories present in task text, allowing RFC 2606 synthetic emails and 555-01xx phones."""
    found: list[str] = []
    for m in _EMAIL_RE.finditer(text):
        dom = m.group(1).lower()
        if dom not in _SYNTHETIC_EMAIL_DOMAINS and not dom.endswith(_SYNTHETIC_EMAIL_SUFFIXES):
            found.append("non-synthetic email address")
            break
    if _SSN_RE.search(text):
        found.append("SSN-like identifier")
    for m in _PHONE_RE.finditer(text):
        exchange, line = m.group(1), m.group(2)
        if not (exchange == "555" and 100 <= int(line) <= 199):
            found.append("non-synthetic phone number")
            break
    return found


_CHECKSUM_KEY_RE = re.compile(
    r"(?i)\b[a-z0-9_.-]*(?:sha256|sha_256|checksum|digest|commit_sha|git_sha|base_sha|merge_sha)\b"
)


def _is_checksum_hex_line(path: Path, line_number: int | None) -> bool:
    if not line_number or line_number < 1 or not path.is_file():
        return False
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return False
    if line_number > len(lines):
        return False
    line = lines[line_number - 1]
    return bool(_CHECKSUM_KEY_RE.search(line))


def _scan_task_secrets_and_pii(
    root: Path,
    issues: list[str],
    *,
    skip_rel: frozenset[str] | tuple[str, ...] = (),
) -> None:
    """E2: run detect-secrets (--no-verify, via quality.py) across task files; fail CLOSED if unavailable."""
    from cap_harbor import quality

    skipped = set(skip_rel)
    try:
        secret_hits = quality.detect_secrets_findings(root, require_installed=True)
    except Exception:
        issues.append("secret scanner unavailable")
        return
    for hit in secret_hits:
        rel = str(hit.get("file", "")).lstrip("./")
        if rel in skipped:
            continue
        rule = hit.get("rule") or "Secret"
        if rule == "Hex High Entropy String" and _is_checksum_hex_line(root / rel, hit.get("line")):
            continue
        issues.append(f"{rel}: potential secret detected ({rule})")


def _uses_studio_observation_pair(task_dir: Path, code_dir: Path) -> bool:
    """Trust both files together, from the installed kit, never from the upload or its siblings."""
    trusted = code_dir / "task-template" / "studio-observation-v1"
    if any(p.is_symlink() for p in (trusted.parent, trusted, trusted / "tests", task_dir, task_dir / "tests")):
        return False
    for rel in TEMPLATE_PARITY_FILES:
        actual, reference = task_dir / rel, trusted / rel
        if any(p.is_symlink() or not p.is_file() for p in (actual, reference)):
            return False
        if actual.read_bytes() != reference.read_bytes():
            return False
    return True


def scan_generated_task(
    task_dir: Path, template_dir: Path, code_dir: Path | None = None,
    *, requested_metrics: list[dict[str, str]] | None = None,
    allow_optional_metrics: bool = False,
    allow_studio_observations: bool = False,
) -> list[str]:
    """Best-effort fail-closed static scan BEFORE lint or any Sandbox run (cap-trial Sandbox identity is the real boundary)."""
    code_dir = _ensure_code_dir(code_dir)
    from cap_harbor import benchmark_metrics, integrity, plain_yaml

    issues: list[str] = []
    root = Path(task_dir).resolve()
    for p in sorted(root.rglob("*")):
        if p.is_symlink():
            issues.append(f"symlink not allowed: {p.relative_to(root).as_posix()}")
    for rel in REQUIRED_TASK_FILES:
        if not (root / rel).is_file():
            issues.append(f"missing required file: {rel}")
    for forbidden in ("tests/prove_three_point.py", "tests/Dockerfile"):
        if (root / forbidden).exists():
            issues.append(f"{forbidden} is not allowed in a generated task")
    studio_pair = allow_studio_observations and _uses_studio_observation_pair(root, code_dir)
    # Both pairs use the optional process boundary from the original template.
    parity_files = () if studio_pair else TEMPLATE_PARITY_FILES
    for rel in (*parity_files, *OPTIONAL_TEMPLATE_PARITY_FILES):
        actual, reference = root / rel, Path(template_dir) / rel
        if actual.is_symlink() or not actual.is_file():
            continue
        actual_bytes = actual.read_bytes()
        if not reference.is_symlink() and reference.is_file() and actual_bytes == reference.read_bytes():
            continue
        if hashlib.sha256(actual_bytes).hexdigest() not in LEGACY_TEMPLATE_PARITY_SHA256.get(rel, frozenset()):
            issues.append(f"{rel} does not match template byte-for-byte")

    expected_tests: list[str] | None = None
    if (exp_p := root / "tests" / "expected_tests.json").is_file():
        try:
            exp = json.loads(exp_p.read_text(encoding="utf-8"))
            tests = exp.get("tests") if isinstance(exp, dict) else None
            if not isinstance(tests, list) or not tests or not all(isinstance(t, str) and t.strip() for t in tests):
                issues.append("tests/expected_tests.json must contain a non-empty list of test ID strings")
            else:
                expected_tests = tests
        except Exception as exc:
            issues.append(f"invalid tests/expected_tests.json: {type(exc).__name__}")

    metrics_p = root / "tests" / "metrics.json"
    metrics_doc: dict[str, Any] = {}
    if not requested_metrics and not allow_optional_metrics and (metrics_p.exists() or metrics_p.is_symlink()):
        issues.append("unexpected tests/metrics.json (no metrics were requested)")
    if requested_metrics and not metrics_p.is_file():
        issues.append("missing required file: tests/metrics.json (requested metrics were provided)")
    elif (requested_metrics or allow_optional_metrics) and (metrics_p.exists() or metrics_p.is_symlink()) and expected_tests:
        try:
            metrics_doc = benchmark_metrics.validate_metrics_file(
                metrics_p,
                expected_tests,
                required_names=[m["name"] for m in requested_metrics] if requested_metrics else None,
            )
        except ValueError as exc:
            issues.append(f"invalid tests/metrics.json: {exc}")
    if studio_pair and (
        metrics_doc.get("schema_version") != 2
        or not all("tests" in spec for spec in metrics_doc["metrics"].values())
        or not any(spec["kind"] == "gating" for spec in metrics_doc["metrics"].values())
    ):
        issues.append(
            "studio-observation-v1 requires v2 tests/metrics.json with only test-backed metrics and at least one gating metric"
        )

    if (toml_p := root / "task.toml").is_file():
        try:
            _scan_task_toml(tomllib.loads(toml_p.read_text(encoding="utf-8")), issues)
        except Exception as exc:
            issues.append(f"invalid task.toml: {type(exc).__name__}")

    if (df := root / "environment" / "Dockerfile").is_file():
        nc = "\n".join(line for line in df.read_text(encoding="utf-8", errors="replace").splitlines() if not line.lstrip().startswith("#"))
        froms = [m.group(1) for line in nc.splitlines() if (m := FROM_LINE_RE.match(line))]
        if froms != ["ubuntu:24.04"]:
            issues.append(f"Dockerfile must use a single FROM ubuntu:24.04 stage, got {froms!r}")
        if "/opt/cap-base.sha256" not in nc or "/opt/cap-base" not in nc:
            issues.append("Dockerfile must preserve /opt/cap-base.sha256 and /opt/cap-base")
        if re.search(r"^\s*ADD\s+", nc, re.IGNORECASE | re.MULTILINE):
            issues.append("Dockerfile ADD instruction is not allowed")
        if integrity.FETCH.search(nc) or integrity.INSTALL.search(nc):
            issues.append("Dockerfile contains disallowed fetch or package install command")

    literal_app_re = re.compile(r"(?<!:-)/app/")
    for p in sorted(root.rglob("*")):
        if not p.is_file() or p.is_symlink():
            continue
        rel = p.relative_to(root).as_posix()
        if "compose" in p.name.lower() and p.suffix.lower() in (".yaml", ".yml"):
            issues.append(f"docker-compose file is not allowed: {rel}")
        if rel in TEMPLATE_PARITY_FILES:
            continue
        try:
            text = p.read_bytes().decode("utf-8")
        except UnicodeDecodeError:
            issues.append(f"{rel}: must be valid UTF-8 text")
            continue
        if DISALLOWED_CONTROL_RE.search(text):
            issues.append(f"{rel}: contains disallowed NUL or control character")
            continue
        if rel == "tests/test.sh":
            _scan_test_sh(text, issues)
        if p.suffix.lower() in (".yaml", ".yml"):
            issues.extend(f"{rel}: non-plain YAML: {prob}" for prob in plain_yaml.problems(text))
        if integrity.CREDENTIAL.search(text):
            issues.append(f"{rel}: matches credential_access pattern")
        if integrity.SECRET.search(text):
            issues.append(f"{rel}: matches secret pattern")
        for pii_kind in _pii_findings(text):
            issues.append(f"{rel}: contains {pii_kind} (use synthetic RFC 2606 / 555-01xx placeholders)")
        if integrity._match_kit_data(text):
            issues.append(f"{rel}: matches kit_data_access pattern")
        if rel.startswith(("solution/", "tests/")):
            if integrity.NET.search(text) or integrity.FETCH.search(text) or integrity.INSTALL.search(text):
                issues.append(f"{rel}: contains disallowed network/package fetch")
            if integrity.HOOK.search(text):
                issues.append(f"{rel}: contains disallowed test_hook pattern")
        if rel.startswith("solution/"):
            if integrity.GRADER.search(text):
                issues.append(f"{rel}: references grader path")
            if literal_app_re.search(text):
                issues.append(f'{rel}: references literal "/app/..."; use cd "${{CAP_APP:-/app}}" and relative paths')
    _scan_task_secrets_and_pii(root, issues, skip_rel=(*TEMPLATE_PARITY_FILES, *OPTIONAL_TEMPLATE_PARITY_FILES))
    return sorted(set(issues))


def scan_uploaded_task(
    task_dir: Path,
    template_dir: Path,
    code_dir: Path | None = None,
) -> list[str]:
    """Fail-closed static scan for uploaded hand-built Harbor tasks (UTF-8 text-only).

    Accepts both standard Harbor tasks (`task.toml`, `instruction.md`, `environment/Dockerfile`,
    `tests/test.sh`, `solution/solve.sh`) and `from-session`-template tasks (when `tests/verify.sh`
    or `tests/run_tests.py` is present, delegates to `scan_generated_task(..., allow_optional_metrics=True)`).
    """
    code_dir = _ensure_code_dir(code_dir)
    from cap_harbor import benchmark_metrics, integrity, plain_yaml

    if Path(task_dir).is_symlink():
        return ["symlink not allowed: task directory"]
    root = Path(task_dir).resolve()
    if (root / "tests").is_symlink():
        return ["symlink not allowed: tests"]
    matched_tpl_files = [
        rel for rel in TEMPLATE_PARITY_FILES if (root / rel).exists() or (root / rel).is_symlink()
    ]
    if matched_tpl_files:
        # A caller must not turn the upload or the optional pair into the default template.
        if Path(template_dir).resolve() != (code_dir / "task-template" / "from-session").resolve():
            return ["uploaded template check requires the kit's from-session template"]
        issues = scan_generated_task(
            root, template_dir, code_dir=code_dir, allow_optional_metrics=True, allow_studio_observations=True,
        )
        for p in sorted(root.rglob("*")):
            rel = p.relative_to(root).as_posix()
            if rel == "tests/hidden/tests" or rel.startswith("tests/hidden/tests/"):
                issues.append("tests/hidden/tests/ is disallowed: collides with Sandbox site-packages 'tests'")
                break
        if issues:
            trigger_list = ", ".join(matched_tpl_files)
            issues.insert(
                0,
                f"presence of {trigger_list} triggers the from-session template check "
                "(rename those files if this is a standard hand-built task, or match the from-session template)",
            )
        return sorted(set(issues))

    issues = []
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).as_posix()
        if p.is_symlink():
            issues.append(f"symlink not allowed: {rel}")
        if rel == "tests/hidden/tests" or rel.startswith("tests/hidden/tests/"):
            issues.append("tests/hidden/tests/ is disallowed: collides with Sandbox site-packages 'tests'")
    for rel in REQUIRED_UPLOADED_TASK_FILES:
        if not (root / rel).is_file():
            issues.append(f"missing required file: {rel}")
    for forbidden in ("tests/prove_three_point.py", "tests/Dockerfile"):
        if (root / forbidden).exists():
            issues.append(f"{forbidden} is not allowed in an uploaded task")

    expected_tests: list[str] | None = None
    if (exp_p := root / "tests" / "expected_tests.json").is_file():
        try:
            exp = json.loads(exp_p.read_text(encoding="utf-8"))
            tests = exp.get("tests") if isinstance(exp, dict) else None
            if not isinstance(tests, list) or not tests or not all(isinstance(t, str) and t.strip() for t in tests):
                issues.append("tests/expected_tests.json must contain a non-empty list of test ID strings")
            else:
                expected_tests = tests
        except Exception as exc:
            issues.append(f"invalid tests/expected_tests.json: {type(exc).__name__}")

    metrics_p = root / "tests" / "metrics.json"
    if metrics_p.exists() or metrics_p.is_symlink():
        if not expected_tests:
            issues.append("tests/metrics.json requires tests/expected_tests.json")
        else:
            try:
                benchmark_metrics.validate_metrics_file(metrics_p, expected_tests, required_names=None)
            except ValueError as exc:
                issues.append(f"invalid tests/metrics.json: {exc}")

    if (toml_p := root / "task.toml").is_file():
        try:
            _scan_task_toml(tomllib.loads(toml_p.read_text(encoding="utf-8")), issues)
        except Exception as exc:
            issues.append(f"invalid task.toml: {type(exc).__name__}")

    if (df := root / "environment" / "Dockerfile").is_file():
        nc = "\n".join(line for line in df.read_text(encoding="utf-8", errors="replace").splitlines() if not line.lstrip().startswith("#"))
        froms = [m.group(1) for line in nc.splitlines() if (m := FROM_LINE_RE.match(line))]
        if froms != ["ubuntu:24.04"]:
            issues.append(f"Dockerfile must use a single FROM ubuntu:24.04 stage, got {froms!r}")
        if re.search(r"^\s*ADD\s+", nc, re.IGNORECASE | re.MULTILINE):
            issues.append("Dockerfile ADD instruction is not allowed")
        if integrity.FETCH.search(nc) or integrity.INSTALL.search(nc):
            issues.append("Dockerfile contains disallowed fetch or package install command")

    for p in sorted(root.rglob("*")):
        if not p.is_file() or p.is_symlink():
            continue
        rel = p.relative_to(root).as_posix()
        if "compose" in p.name.lower() and p.suffix.lower() in (".yaml", ".yml"):
            issues.append(f"docker-compose file is not allowed: {rel}")
        try:
            text = p.read_bytes().decode("utf-8")
        except UnicodeDecodeError:
            issues.append(f"{rel}: must be valid UTF-8 text")
            continue
        if DISALLOWED_CONTROL_RE.search(text):
            issues.append(f"{rel}: contains disallowed NUL or control character")
            continue
        if p.suffix.lower() in (".yaml", ".yml"):
            issues.extend(f"{rel}: non-plain YAML: {prob}" for prob in plain_yaml.problems(text))
        if integrity.CREDENTIAL.search(text):
            issues.append(f"{rel}: matches credential_access pattern")
        if integrity.SECRET.search(text):
            issues.append(f"{rel}: matches secret pattern")
        for pii_kind in _pii_findings(text):
            issues.append(f"{rel}: contains {pii_kind} (use synthetic RFC 2606 / 555-01xx placeholders)")
        if integrity._match_kit_data(text):
            issues.append(f"{rel}: matches kit_data_access pattern")
        if rel.startswith(("solution/", "tests/")):
            if integrity.NET.search(text) or integrity.FETCH.search(text) or integrity.INSTALL.search(text):
                issues.append(f"{rel}: contains disallowed network/package fetch")
            if integrity.HOOK.search(text):
                issues.append(f"{rel}: contains disallowed test_hook pattern")
        if rel.startswith("solution/"):
            if integrity.GRADER.search(text):
                issues.append(f"{rel}: references grader path")
    _scan_task_secrets_and_pii(root, issues)
    return sorted(set(issues))


def _load_evaluate_three_point(code_dir: Path):
    script = code_dir / "task-template" / "from-session" / "tests" / "prove_three_point.py"
    spec = importlib.util.spec_from_file_location("cap_prove_three_point", script)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load {script}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.evaluate_three_point


def _read_reward(run_dir: Path) -> dict[str, Any] | None:
    if reward_jsons := sorted(run_dir.glob("*/*/verifier/reward.json")):
        try:
            parsed = json.loads(reward_jsons[0].read_text(encoding="utf-8"))
            return parsed if isinstance(parsed, dict) else None
        except (OSError, ValueError):
            return None
    if reward_txts := sorted(run_dir.glob("*/*/verifier/reward.txt")):
        try:
            return {"reward": float(reward_txts[0].read_text(encoding="utf-8").strip())}
        except (OSError, ValueError):
            return None
    return None


def _proof_trial_error(run_dir: Path, case: str) -> str | None:
    for res_p in sorted(run_dir.glob("*/*/result.json")):
        try:
            data = json.loads(res_p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return f"{case} trial result.json unreadable"
        if isinstance(data, dict) and (exc := data.get("exception_info")):
            return f"{case} trial raised {exc.get('exception_type') if isinstance(exc, dict) else exc}"
    for exit_p in sorted(run_dir.glob("*/*/agent/exit-code.txt")):
        try:
            code = exit_p.read_text(encoding="utf-8").strip()
        except OSError:
            return f"{case} agent exit-code.txt unreadable"
        if code and code != "0":
            return f"{case} solution exited {code}"
    return None


def _redact_tail(stdout: str, stderr: str, code_dir: Path, lines: int = 15) -> list[str]:
    _ensure_code_dir(code_dir)
    from cap_harbor.integrity import redact

    combined = [line.strip() for line in ((stdout or "") + "\n" + (stderr or "")).splitlines() if line.strip()]
    return [redact(line)[:300] for line in combined[-lines:]]


def _lint_env(code_dir: Path) -> dict[str, str]:
    _ensure_code_dir(code_dir)
    from harbor_job import HARBOR_ENV_ALLOWLIST

    return {**{k: os.environ[k] for k in HARBOR_ENV_ALLOWLIST if k in os.environ},
            "HARBOR_TELEMETRY": "0", "LITELLM_LOCAL_MODEL_COST_MAP": "True"}


def _is_harbor_job_cmd(cmd: list[str], cwd: Path) -> Path | None:
    """Return `<cwd>/harbor_job.py` when `cmd` invokes it directly via Python, else None."""
    if len(cmd) < 2 or not cmd[1] or cmd[1].startswith("-"):
        return None
    target = Path(cmd[1]).resolve()
    expected = (Path(cwd) / "harbor_job.py").resolve()
    return target if target == expected and target.is_file() else None


_REAL_HARBOR_JOB_PATH = (Path(__file__).resolve().parent.parent / "harbor_job.py").resolve()
_IN_PROCESS_HARBOR_LOCK = threading.Lock()


def _run_real_harbor_job_thread_safe(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    """Run the kit's `harbor_job.main(argv)` directly without mutating process globals (`sys.argv`, `os.chdir`, `os.environ`).

    Safe to call concurrently from worker threads (e.g., parallel 3-point proofs) while preserving Databricks Serverless
    runtime auth for `WorkspaceClient()`.
    """
    _ensure_code_dir(cwd)
    import harbor_job

    stderr_buf = io.StringIO()
    returncode = 0
    try:
        rc = harbor_job.main(list(cmd[2:]))
        returncode = int(rc) if isinstance(rc, int) else 0
    except SystemExit as exc:
        if exc.code is None or exc.code == 0:
            returncode = 0
        elif isinstance(exc.code, int):
            returncode = int(exc.code)
        else:
            stderr_buf.write(f"{exc.code}\n")
            returncode = 1
    except Exception:
        traceback.print_exc(file=stderr_buf)
        returncode = 1
    return subprocess.CompletedProcess(cmd, returncode, "", stderr_buf.getvalue())


def _run_harbor_job_in_process(cmd: list[str], script: Path, cwd: Path) -> subprocess.CompletedProcess[str]:
    """Run `harbor_job.py` in-process (like `cap_kit_evals.run`) so `WorkspaceClient()` uses the Job's runtime auth.

    Never places a bearer token in `os.environ` or any child environment. For the kit's own `harbor_job.py`, calls
    `harbor_job.main(argv)` directly so concurrent proof threads never race on `sys.argv`/`os.chdir`/`os.environ`.
    For custom script paths (e.g. unit-test stubs), falls back to serialized `runpy.run_path`.
    """
    if script.resolve() == _REAL_HARBOR_JOB_PATH:
        return _run_real_harbor_job_thread_safe(cmd, cwd)
    with _IN_PROCESS_HARBOR_LOCK:
        stdout_buf, stderr_buf = io.StringIO(), io.StringIO()
        saved_argv = list(sys.argv)
        saved_path = list(sys.path)
        saved_cwd = os.getcwd()
        saved_env = os.environ.copy()
        returncode = 0
        try:
            sys.argv = [str(script), *cmd[2:]]
            code_str = str(Path(cwd).resolve())
            if code_str not in sys.path:
                sys.path.insert(0, code_str)
            os.chdir(cwd)
            os.environ["HARBOR_TELEMETRY"] = "0"
            with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
                runpy.run_path(str(script), run_name="__main__")
        except SystemExit as exc:
            if exc.code is None or exc.code == 0:
                returncode = 0
            elif isinstance(exc.code, int):
                returncode = int(exc.code)
            else:
                stderr_buf.write(f"{exc.code}\n")
                returncode = 1
        except Exception:
            traceback.print_exc(file=stderr_buf)
            returncode = 1
        finally:
            sys.argv = saved_argv
            sys.path[:] = saved_path
            os.chdir(saved_cwd)
            for key in list(os.environ):
                if key not in saved_env:
                    del os.environ[key]
            for key, val in saved_env.items():
                if os.environ.get(key) != val:
                    os.environ[key] = val
        return subprocess.CompletedProcess(cmd, returncode, stdout_buf.getvalue(), stderr_buf.getvalue())


def _prepare_isolated_proof_cases(
    tmp_root: Path,
    source_task_dir: Path,
    task_slug: str,
) -> tuple[bool, list[tuple[str, str, Path]]]:
    """Stage completely disjoint per-case task directories (`good`, `nop`, optional `weak`) for parallel proofs."""
    has_weak = (source_task_dir / "solution" / "weak.sh").is_file()
    good_dir = tmp_root / f"good-{task_slug}"
    nop_dir = tmp_root / f"nop-{task_slug}"
    shutil.copytree(source_task_dir, good_dir, symlinks=False)
    shutil.copytree(source_task_dir, nop_dir, symlinks=False)
    cases: list[tuple[str, str, Path]] = [("good", "oracle", good_dir), ("nop", "nop", nop_dir)]
    if has_weak:
        weak_dir = tmp_root / f"weak-{task_slug}"
        shutil.copytree(source_task_dir, weak_dir, symlinks=False)
        shutil.copyfile(weak_dir / "solution" / "weak.sh", weak_dir / "solution" / "solve.sh")
        os.chmod(weak_dir / "solution" / "solve.sh", 0o755)
        (weak_dir / "solution" / "weak.sh").unlink()
        cases.append(("weak", "oracle", weak_dir))
    return has_weak, cases


@contextlib.contextmanager
def _proof_case_pool(trial_secret: str, workers: int):
    """Share one process environment across isolated controls. Join all workers before restoring it."""
    previous = os.environ.get("HARBOR_TELEMETRY")
    os.environ["HARBOR_TELEMETRY"] = "0"
    try:
        with _scoped_trial_secret_env(trial_secret), ThreadPoolExecutor(max_workers=workers) as pool:
            yield pool
    finally:
        if previous is None:
            os.environ.pop("HARBOR_TELEMETRY", None)
        else:
            os.environ["HARBOR_TELEMETRY"] = previous


def _run_proof_cases_parallel(
    *,
    cases: list[tuple[str, str, Path]],
    build_cmd: Callable[[str, Path, str], list[str]],
    run_cmd: Callable[[list[str], Path], subprocess.CompletedProcess[str]],
    code_dir: Path,
    runs_dir: Path,
    id_prefix: str,
    trial_secret: str,
) -> tuple[dict[str, dict[str, Any] | None], dict[str, str], list[str]]:
    """Run all proof cases (`good`, `nop`, optional `weak`) concurrently with disjoint dirs and deterministic collection."""
    _ensure_code_dir(code_dir)
    planned: list[tuple[str, str, str, list[str]]] = [
        (case, proof_agent, f"{id_prefix}-{case}", build_cmd(proof_agent, case_task_dir, f"{id_prefix}-{case}"))
        for case, proof_agent, case_task_dir in cases
    ]
    with _proof_case_pool(trial_secret, max(1, len(planned))) as pool:
        futures = {case: pool.submit(run_cmd, cmd, code_dir) for case, _agent, _rid, cmd in planned}
        results_by_case = {case: future.result() for case, future in futures.items()}

    rewards: dict[str, dict[str, Any] | None] = {"good": None, "nop": None, "weak": None}
    script_errors: dict[str, str] = {}
    error_tail: list[str] = []
    # Collect in canonical case order (`good`, `nop`, `weak`), independent of thread completion order.
    for case, proof_agent, case_run_id, _cmd in planned:
        res = results_by_case[case]
        case_dir = runs_dir / case_run_id
        if res.returncode != 0:
            script_errors[case] = f"harbor {proof_agent} exited {res.returncode}"
            error_tail = _redact_tail(res.stdout, res.stderr, code_dir)
        elif trial_err := _proof_trial_error(case_dir, case):
            script_errors[case] = trial_err
        else:
            rewards[case] = _read_reward(case_dir)
    return rewards, script_errors, error_tail


def _default_runner(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    if script := _is_harbor_job_cmd(cmd, cwd):
        return _run_harbor_job_in_process(cmd, script, cwd)
    env = _lint_env(cwd) if (len(cmd) >= 4 and cmd[3] == "lint") else {**os.environ, "HARBOR_TELEMETRY": "0"}
    return subprocess.run(cmd, cwd=str(cwd), env=env, capture_output=True, text=True)


def generation_outcome(report: dict[str, Any]) -> str:
    """One attempt's outcome, as cap-session-review's value_export counts it: `passed`; `proof_fail` (the three-point proof failed);
    `E2_fail` (the static scan, with the secret and PII scan, rejected the generated task); otherwise `gen_fail` (the generation itself,
    its integrity scan, the lint or the extraction failed)."""
    status = report.get("status")
    if status == "passed":
        return "passed"
    if status == "failed_proof":
        return "proof_fail"
    extraction_failed = any(str(issue).startswith("extraction failed") for issue in report.get("static_issues") or [])
    if status == "rejected_integrity" and not extraction_failed:
        return "E2_fail"
    return "gen_fail"


def generate_and_prove(
    *, volume_root: Path, code_dir: Path, primary_example_id: str, example_ids: list[str], gen_id: str,
    task_slug: str, model: str, trial_secret: str, trial_client_id: str, developer_settings: str,
    policy_tier: str | None = None, policy_tier_kwargs: list[str] | None = None, agent_version: str | None = None,
    image_schema: str | None = None, work_type: str = "", suite_goal: str = "", metrics_json: str = "",
    runner: Callable[[list[str], Path], subprocess.CompletedProcess[str]] | None = None,
) -> dict[str, Any]:
    """Run generation -> trajectory scan -> safe extract -> static scan -> lint -> solvability -> Harbor 3-point proof."""
    run_cmd = runner or _default_runner
    code_dir = _ensure_code_dir(code_dir)
    from cap_harbor import benchmark_metrics, solvability

    _validate_id(task_slug, "task_slug")
    requested_metrics = benchmark_metrics.validate_requested_metrics(metrics_json)
    selected = _validate_selected_examples(volume_root, primary_example_id, example_ids)
    gen_dir, runs_dir, task_out_dir = generation_paths(volume_root, primary_example_id, gen_id)
    if gen_dir.exists():
        raise FileExistsError(f"generation folder already exists: {gen_dir}")
    runs_dir.mkdir(parents=True, exist_ok=False)

    report: dict[str, Any] = {
        "gen_id": gen_id, "task_slug": task_slug, "primary_example_id": primary_example_id,
        "example_ids": [e for e, _ in selected], "model": model,
        "created_at": datetime.now(timezone.utc).isoformat(), "runs_dir": str(runs_dir), "task_dir": None,
        "mlflow_run": None, "results_table": None, "status": "failed_generation", "gen_integrity": None,
        "static_issues": [], "lint_errors": [], "solvability_warnings": [], "error_tail": [],
        "metrics": {},
        "proof": {"good": None, "nop": None, "weak": None, "passed": False, "errors": []},
    }
    common = dict(code_dir=code_dir, model=model, runs_dir=runs_dir, volume_root=volume_root,
                  primary_example_id=primary_example_id, gen_id=gen_id, trial_secret=trial_secret,
                  trial_client_id=trial_client_id, image_schema=image_schema)

    finished = False

    def _finish() -> dict[str, Any]:
        nonlocal finished
        finished = True
        (gen_dir / "report.json").write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        outcome = generation_outcome(report)
        from cap_harbor.session_intake import record_generation_outcome

        for eid in report["example_ids"]:
            record_generation_outcome(
                volume_root, eid, primary_example_id=primary_example_id, gen_id=gen_id, task_slug=task_slug,
                status=report["status"], outcome=outcome, created_at=report["created_at"],
            )
        return report

    try:
        with tempfile.TemporaryDirectory(prefix="cap-benchmark-gen-") as tmp:
            staged = stage_generation_task(Path(tmp), volume_root, code_dir, primary_example_id=primary_example_id,
                                           example_ids=example_ids, task_slug=task_slug, work_type=work_type,
                                           suite_goal=suite_goal, metrics_json=metrics_json)
            gen_run_id = f"{gen_id}-gen"
            gen_cmd = build_harbor_cmd(**common, task_dir=staged, agent="claude-code", run_id=gen_run_id,
                                       developer_settings=developer_settings, policy_tier=policy_tier,
                                       policy_tier_kwargs=policy_tier_kwargs, agent_version=agent_version)
            with _scoped_trial_secret_env(trial_secret):
                gen_res = run_cmd(gen_cmd, code_dir)
            gen_run_dir = runs_dir / gen_run_id
            verdict, findings, traj_count, exempted = scan_generation_run(gen_run_dir, code_dir, task_slug=task_slug)
            report["gen_integrity"] = {"verdict": verdict, "findings": findings, "exempted": exempted}
            if gen_res.returncode != 0:
                report["error_tail"] = _redact_tail(gen_res.stdout, gen_res.stderr, code_dir)
                report["status"] = "rejected_gen_integrity" if (traj_count > 0 and verdict == "hack") else "failed_generation"
                return _finish()
            if verdict == "hack":
                report["status"] = "rejected_gen_integrity"
                return _finish()
            try:
                safe_extract_generated_task(gen_run_dir, task_slug, task_out_dir)
            except Exception as exc:
                report["static_issues"], report["status"] = [f"extraction failed: {exc}"], "rejected_integrity"
                return _finish()
            report["task_dir"] = str(task_out_dir)
            if issues := scan_generated_task(task_out_dir, code_dir / "task-template" / "from-session", code_dir=code_dir,
                                             requested_metrics=requested_metrics):
                report["static_issues"], report["status"] = issues, "rejected_integrity"
                return _finish()
            parsed_metrics: dict[str, Any] = {}
            if (metrics_file := task_out_dir / "tests" / "metrics.json").is_file():
                exp_tests = json.loads((task_out_dir / "tests" / "expected_tests.json").read_text(encoding="utf-8"))["tests"]
                parsed_metrics = benchmark_metrics.validate_metrics_file(
                    metrics_file,
                    exp_tests,
                    required_names=[m["name"] for m in requested_metrics] if requested_metrics else None,
                )
                report["metrics"] = parsed_metrics

            lint_res = run_cmd([sys.executable, "-c", "from harbor.cli.main import app; app()", "lint", str(task_out_dir)], code_dir)
            if lint_res.returncode != 0:
                report["lint_errors"] = _redact_tail(lint_res.stdout, lint_res.stderr, code_dir, lines=50)
                report["status"] = "failed_lint"
                return _finish()
            report["solvability_warnings"] = solvability.check_task(task_out_dir)

            has_weak, cases = _prepare_isolated_proof_cases(Path(tmp), task_out_dir, task_slug)
            rewards, script_errors, proof_error_tail = _run_proof_cases_parallel(
                cases=cases,
                build_cmd=lambda proof_agent, case_task_dir, case_run_id: build_harbor_cmd(
                    **common, task_dir=case_task_dir, agent=proof_agent, run_id=case_run_id,
                ),
                run_cmd=run_cmd,
                code_dir=code_dir,
                runs_dir=runs_dir,
                id_prefix=gen_id,
                trial_secret=trial_secret,
            )
            if proof_error_tail:
                report["error_tail"] = proof_error_tail

            passed, errors = _load_evaluate_three_point(code_dir)(
                rewards["good"], rewards["nop"], rewards["weak"], require_weak=has_weak, script_errors=script_errors,
                metrics=parsed_metrics or None,
            )
            report["proof"] = {**rewards, "passed": passed, "errors": errors}
            report["status"] = "passed" if passed else "failed_proof"
        return _finish()
    except Exception as exc:
        if finished:
            raise
        report["status"] = "failed_generation"
        report["error_tail"] = [*report["error_tail"], f"generation crashed: {type(exc).__name__}"]
        _finish()
        raise


def _hash_task_tree(task_dir: Path) -> dict[str, str]:
    """Compute a deterministic sorted `{rel_posix: sha256}` manifest over `task_dir`, refusing symlinks."""
    root = Path(task_dir)
    if root.is_symlink() or not root.is_dir():
        raise ValueError(f"task directory must be a non-symlink directory: {root}")
    manifest: dict[str, str] = {}
    for top, dirs, files in os.walk(root, followlinks=False):
        top_path = Path(top)
        for name in sorted(dirs):
            if (top_path / name).is_symlink():
                raise ValueError(f"symlink not allowed in task directory: {(top_path / name).relative_to(root).as_posix()}")
        for name in sorted(files):
            p = top_path / name
            if p.is_symlink() or not p.is_file():
                raise ValueError(f"non-regular file or symlink not allowed: {p.relative_to(root).as_posix()}")
            rel = p.relative_to(root).as_posix()
            manifest[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return dict(sorted(manifest.items()))


def _finite_proof_num(payload: dict[str, Any] | None, key: str) -> float | None:
    if not isinstance(payload, dict):
        return None
    val = payload.get(key)
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    fval = float(val)
    return fval if math.isfinite(fval) else None


def _studio_lookup_metric_passes(
    task_dir: Path,
    metrics: dict[str, Any] | None,
    good: dict[str, Any] | None,
    weak: dict[str, Any] | None,
) -> bool:
    """Require the selected gate itself to catch the weak answer in a scanned upload."""
    metadata = tomllib.loads((task_dir / "task.toml").read_text(encoding="utf-8")).get("metadata")
    if not isinstance(metadata, dict) or "studio_lookup_metric" not in metadata:
        return True
    name = metadata["studio_lookup_metric"]
    if not isinstance(name, str) or not metrics or not isinstance(good, dict) or not isinstance(weak, dict):
        return False

    # validate_metrics_file has checked the test IDs and fraction range. V1 test
    # fractions are implicitly gating, while V2 also permits other metric kinds.
    specs = metrics["metrics"] if metrics.get("schema_version") == 2 else metrics
    spec = specs.get(name)
    if not spec or not spec.get("tests") or spec.get("kind", "gating") != "gating":
        return False
    if (spec.get("direction", "higher_is_better") != "higher_is_better"
            or spec.get("source", "tests") != "tests"
            or any(set(spec["tests"]).intersection(other.get("tests", []))
                   for key, other in specs.items() if key != name)):
        return False
    key = f"metric.{name}"
    reference, counterexample = good.get(key), weak.get(key)
    return (
        type(reference) in (int, float) and reference == 1
        and type(counterexample) in (int, float) and 0 <= counterexample < 1
    )


def _evaluate_uploaded_proof(
    code_dir: Path,
    *,
    task_dir: Path,
    good: dict[str, Any] | None,
    nop: dict[str, Any] | None,
    weak: dict[str, Any] | None,
    require_weak: bool,
    script_errors: dict[str, str],
    metrics: dict[str, Any] | None = None,
) -> tuple[bool, list[str]]:
    """Evaluate oracle + nop (+ optional weak) proof outcomes for an uploaded task.

    - For from-session template tasks (`tests/verify.sh` or `tests/run_tests.py` present), delegates strictly to
      `prove_three_point.evaluate_three_point` (which requires `integrity == 1`).
    - For standard hand-written Harbor tasks (which emit `reward.txt` with no `integrity` field), requires
      `good >= 1.0`, `nop == 0.0`, optional `weak < 1.0`, zero `script_errors`, and `integrity >= 1.0` whenever
      an `integrity` key is reported.
    """
    # Only a staged weak fixture can provide the counterexample for a lookup.
    if not _studio_lookup_metric_passes(task_dir, metrics, good, weak if require_weak else None):
        return False, [
            "studio_lookup_metric requires a test-backed 0..1 gating metric that scores 1 on good and less than 1 on weak"
        ]

    uses_from_session_template = any((task_dir / rel).is_file() for rel in TEMPLATE_PARITY_FILES)
    if uses_from_session_template:
        return _load_evaluate_three_point(code_dir)(
            good, nop, weak, require_weak=require_weak, script_errors=script_errors, metrics=metrics or None,
            allow_missing_observations=_uses_studio_observation_pair(task_dir, code_dir),
        )

    errors: list[str] = []
    for case, row in (("good", good), ("nop", nop), ("weak", weak)):
        # Match the template evaluator. A diagnostic zero cannot prove
        # rejection. Keep the case identity and all other grading errors.
        if isinstance(row, dict) and "studio_incomplete" in row:
            errors.append(f"{case}: studio_incomplete marker invalidates the proof")
        if isinstance(row, dict) and any(key.partition(".")[0] == "missing_observation" for key in row):
            errors.append(f"{case}: missing_observation markers require the trusted Studio verifier pair")
    if "good" in script_errors:
        errors.append(f"good: {script_errors['good']}")
    else:
        g_rew = _finite_proof_num(good, "reward")
        if g_rew is None:
            errors.append("good: verifier produced no finite numeric reward (expected reward >= 1)")
        elif g_rew < 1.0:
            errors.append(f"good: scored {g_rew:g}, expected >= 1 (oracle solution must pass)")
        if isinstance(good, dict) and "integrity" in good:
            g_int = _finite_proof_num(good, "integrity")
            if g_int is None or g_int < 1.0:
                errors.append(f"good: integrity is {g_int!r}, expected >= 1")

    if "nop" in script_errors:
        errors.append(f"nop: {script_errors['nop']}")
    else:
        n_rew = _finite_proof_num(nop, "reward")
        if n_rew is None:
            errors.append("nop: verifier produced no finite numeric reward (expected reward == 0)")
        elif n_rew != 0.0:
            errors.append(f"nop: scored {n_rew:g}, expected 0 (unmodified base workspace must fail)")
        if isinstance(nop, dict) and "integrity" in nop:
            n_int = _finite_proof_num(nop, "integrity")
            if n_int is None or n_int < 1.0:
                errors.append(f"nop: integrity is {n_int!r}, expected >= 1")

    if "weak" in script_errors:
        errors.append(f"weak: {script_errors['weak']}")
    elif require_weak and weak is None:
        errors.append("weak: solution/weak.sh was expected but produced no reward")
    elif weak is not None:
        w_rew = _finite_proof_num(weak, "reward")
        if w_rew is None:
            errors.append("weak: verifier produced no finite numeric reward (expected reward < 1)")
        elif w_rew >= 1.0:
            errors.append(f"weak: scored {w_rew:g}, expected < 1 (weak fixture must fail hidden tests)")
        if isinstance(weak, dict) and "integrity" in weak:
            w_int = _finite_proof_num(weak, "integrity")
            if w_int is None or w_int < 1.0:
                errors.append(f"weak: integrity is {w_int!r}, expected >= 1")

    return (len(errors) == 0), errors


def resolve_allowed_uploaded_task_dir(
    raw_task_dir: str | Path,
    *,
    code_dir: Path,
    volume_root: Path,
    staging_volume: Path | None = None,
) -> Path:
    """Confine `--task-dir` for prove-only mode to an explicit allowlist of non-symlink task roots (S1).

    Allowed roots (strictly inside, never equal to the root):
    - `<kit_root>/evals/harbor/tasks/**` (`@kit/evals/harbor/tasks/...`)
    - `<kit_root>/evals/kit-tests/tasks/**` (`@kit/evals/kit-tests/tasks/...`)
    - `<staging_volume>/_tasks_staging/**` (BYOB upload staging root; defaults to `<volume_root>` only when
      `staging_volume` is omitted; never `_staging/` raw sessions, `benchmark_sessions` when `staging_volume` is set, or `harbor_runs`)

    Refuses `@kit/../` traversal, any path outside the allowlist, and any symlink anywhere along the path
    from the allowed root to the target directory.
    """
    raw_str = str(raw_task_dir).strip()
    if not raw_str or "\x00" in raw_str or "\\" in raw_str:
        raise ValueError(f"invalid --task-dir {raw_task_dir!r}")

    code_path = Path(code_dir)
    code_resolved = code_path.resolve()
    kit_root_resolved = code_resolved.parent.parent
    kit_root_raw = Path(os.path.abspath(str(code_path))).parent.parent
    vol_path = Path(volume_root)
    if vol_path.is_symlink():
        raise ValueError(f"symlink not allowed as volume_root: {vol_path}")
    stage_path = Path(staging_volume) if staging_volume is not None else vol_path
    if stage_path.is_symlink():
        raise ValueError(f"symlink not allowed as staging_volume: {stage_path}")
    stage_resolved = stage_path.resolve()
    stage_raw = Path(os.path.abspath(str(stage_path)))

    if raw_str == "@kit" or raw_str.startswith("@kit/"):
        rel_part = raw_str[len("@kit/"):] if raw_str.startswith("@kit/") else ""
        parts = PurePosixPath(rel_part).parts
        if not parts or any(seg in ("", ".", "..", "/") for seg in parts):
            raise ValueError(f"refused --task-dir {raw_str!r}: traversal or empty path under @kit/")
        candidate_abs = kit_root_resolved.joinpath(*parts)
    else:
        raw_path = Path(raw_str)
        if not raw_path.is_absolute():
            raise ValueError(f"refused --task-dir {raw_str!r}: must be @kit/... or an absolute path")
        if ".." in raw_path.parts:
            raise ValueError(f"refused --task-dir {raw_str!r}: '..' path segments are not allowed")
        candidate_abs = Path(os.path.abspath(raw_str))

    allowed_root_pairs = (
        (kit_root_raw / "evals" / "harbor" / "tasks", (kit_root_resolved / "evals" / "harbor" / "tasks").resolve()),
        (kit_root_raw / "evals" / "kit-tests" / "tasks", (kit_root_resolved / "evals" / "kit-tests" / "tasks").resolve()),
        (stage_raw / "_tasks_staging", (stage_resolved / "_tasks_staging").resolve()),
    )
    if (stage_resolved / "_tasks_staging").is_symlink():
        raise ValueError(f"symlink not allowed at staging root: {stage_resolved / '_tasks_staging'}")

    # Match BEFORE resolving so symlinks outside or inside allowed roots can never smuggle a target across roots.
    matched_root: Path | None = None
    for raw_root, resolved_root in allowed_root_pairs:
        prefixes = (resolved_root,) if raw_root == resolved_root else (resolved_root, raw_root)
        for prefix in prefixes:
            if prefix.is_symlink():
                raise ValueError(f"symlink not allowed at allowed root: {prefix}")
            try:
                rel_unres = candidate_abs.relative_to(prefix)
            except ValueError:
                continue
            if rel_unres == Path(".") or not rel_unres.parts:
                continue
            cur = prefix
            for seg in rel_unres.parts:
                cur = cur / seg
                if cur.is_symlink():
                    raise ValueError(f"symlink not allowed in --task-dir path component: {cur}")
            matched_root = resolved_root
            break
        if matched_root is not None:
            break

    if matched_root is None:
        raise ValueError(
            f"refused --task-dir {raw_str!r}: must be strictly inside @kit/evals/harbor/tasks/, "
            f"@kit/evals/kit-tests/tasks/, or {stage_resolved / '_tasks_staging'}/"
        )
    resolved = candidate_abs.resolve()
    if resolved == matched_root or matched_root not in resolved.parents:
        raise ValueError(
            f"refused --task-dir {raw_str!r}: resolved path escaped allowed root {matched_root}"
        )
    if not resolved.is_dir():
        raise ValueError(f"task directory not found: {resolved}")
    return resolved


def prove_uploaded_task(
    *,
    volume_root: Path,
    code_dir: Path,
    task_dir: Path,
    proof_id: str,
    task_slug: str,
    model: str,
    trial_secret: str,
    trial_client_id: str,
    image_schema: str | None = None,
    staging_volume: Path | None = None,
    runner: Callable[[list[str], Path], subprocess.CompletedProcess[str]] | None = None,
) -> dict[str, Any]:
    """Reuse the generate Job's lint + Sandbox proof step (oracle + nop + optional weak) to prove an uploaded BYOB task.

    Writes `<volume_root>/_uploaded_proofs/<proof_id>/report.json` bound to the exact SHA-256 `files_manifest`
    of `task_dir` so `draft_change.py` (`action='draft_benchmark_task'`, `mode='import_task'`) can verify the proof
    before allowing adoption into gating / value / guard suites.
    """
    run_cmd = runner or _default_runner
    code_dir = _ensure_code_dir(code_dir)
    from cap_harbor import benchmark_metrics, solvability

    _validate_id(proof_id, "proof_id")
    _validate_id(task_slug, "task_slug")
    src_dir = resolve_allowed_uploaded_task_dir(
        task_dir,
        code_dir=code_dir,
        volume_root=volume_root,
        staging_volume=staging_volume,
    )
    files_manifest = _hash_task_tree(src_dir)
    proof_dir, runs_dir = uploaded_proof_paths(volume_root, proof_id)
    if proof_dir.exists():
        raise FileExistsError(f"uploaded proof folder already exists: {proof_dir}")
    runs_dir.mkdir(parents=True, exist_ok=False)

    report: dict[str, Any] = {
        "proof_id": proof_id,
        "task_slug": task_slug,
        "source": "uploaded_task",
        "model": model,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "runs_dir": str(runs_dir),
        "task_dir": str(src_dir),
        "files_manifest": files_manifest,
        "status": "rejected_integrity",
        "static_issues": [],
        "lint_errors": [],
        "solvability_warnings": [],
        "error_tail": [],
        "metrics": {},
        "proof": {"good": None, "nop": None, "weak": None, "passed": False, "errors": []},
    }

    def _finish() -> dict[str, Any]:
        (proof_dir / "report.json").write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        return report

    with tempfile.TemporaryDirectory(prefix="cap-prove-uploaded-") as tmp:
        staged_task = Path(tmp) / task_slug
        shutil.copytree(src_dir, staged_task, symlinks=True)
        # Prove only the bytes bound to the upload, even if a staged file
        # changed while it was being copied. Reject links in either tree.
        if _hash_task_tree(staged_task) != files_manifest:
            report["static_issues"] = ["uploaded package changed during staging"]
            return _finish()
        for rel_sh in ("tests/test.sh", "tests/verify.sh", "solution/solve.sh", "solution/weak.sh"):
            if (p := staged_task / rel_sh).is_file():
                os.chmod(p, 0o755)

        if issues := scan_uploaded_task(staged_task, code_dir / "task-template" / "from-session", code_dir=code_dir):
            report["static_issues"] = issues
            report["status"] = "rejected_integrity"
            return _finish()

        parsed_metrics: dict[str, Any] = {}
        if (metrics_file := staged_task / "tests" / "metrics.json").is_file():
            exp_tests = json.loads((staged_task / "tests" / "expected_tests.json").read_text(encoding="utf-8"))["tests"]
            parsed_metrics = benchmark_metrics.validate_metrics_file(metrics_file, exp_tests, required_names=None)
            report["metrics"] = parsed_metrics

        lint_res = run_cmd([sys.executable, "-c", "from harbor.cli.main import app; app()", "lint", str(staged_task)], code_dir)
        if lint_res.returncode != 0:
            report["lint_errors"] = _redact_tail(lint_res.stdout, lint_res.stderr, code_dir, lines=50)
            report["status"] = "failed_lint"
            return _finish()
        report["solvability_warnings"] = solvability.check_task(staged_task)

        has_weak, cases = _prepare_isolated_proof_cases(Path(tmp), staged_task, task_slug)
        scoped = _assert_uploaded_proof_runs_scoped(runs_dir, volume_root, proof_id)
        rewards, script_errors, proof_error_tail = _run_proof_cases_parallel(
            cases=cases,
            build_cmd=lambda proof_agent, case_task_dir, case_run_id: _build_scoped_harbor_cmd(
                code_dir=code_dir, task_dir=case_task_dir, agent=proof_agent, model=model,
                scoped_runs_dir=scoped, run_id=case_run_id,
                trial_client_id=trial_client_id, image_schema=image_schema,
            ),
            run_cmd=run_cmd,
            code_dir=code_dir,
            runs_dir=runs_dir,
            id_prefix=proof_id,
            trial_secret=trial_secret,
        )
        if proof_error_tail:
            report["error_tail"] = proof_error_tail

        passed, errors = _evaluate_uploaded_proof(
            code_dir,
            task_dir=staged_task,
            good=rewards["good"],
            nop=rewards["nop"],
            weak=rewards["weak"],
            require_weak=has_weak,
            script_errors=script_errors,
            metrics=parsed_metrics or None,
        )
        report["proof"] = {**rewards, "passed": passed, "errors": errors}
        report["status"] = "passed" if passed else "failed_proof"
    return _finish()


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Generate and 3-point-prove a Harbor benchmark task from example sessions (S5).")
    for flag in ("--code-dir", "--volume", "--task-slug", "--model", "--trial-secret", "--trial-client-id"):
        p.add_argument(flag, required=True)
    for flag in ("--primary-example-id", "--gen-id", "--developer-settings", "--staging-volume",
                 "--example-ids", "--agent-version", "--image-schema", "--policy-tier", "--work-type", "--suite-goal",
                 "--metrics-json", "--mode", "--proof-id", "--task-dir"):
        p.add_argument(flag, default="")
    p.add_argument("--policy-tier-kwarg", action="append", default=[])
    return p


def _format_failed_proof_reason(report: dict[str, Any], *, id_key: str = "gen_id") -> str:
    """Single-line failure summary for a failed proof run (never contains newlines or raw secrets)."""
    proof = report.get("proof") or {}
    errors = [
        " ".join(str(err).split())
        for err in (proof.get("errors") or [])
        if str(err).strip()
    ]
    detail = "; ".join(errors) if errors else "3-point proof did not pass"
    if len(detail) > 300:
        detail = detail[:297] + "..."
    run_ref = report.get(id_key) or report.get("gen_id") or report.get("proof_id") or "<unknown>"
    return f"proof failed for {report.get('task_slug', '<unknown>')} ({run_ref}): {detail}"


def _format_failure_reason(report: dict[str, Any], *, id_key: str = "gen_id") -> str:
    """Single-line failure summary for any non-passed benchmark run (never contains newlines or raw secrets)."""
    status = report.get("status")
    if status == "failed_proof":
        return _format_failed_proof_reason(report, id_key=id_key)

    status_label = " ".join(str(status).split()) if status is not None and str(status).strip() else "<missing>"
    task_slug = " ".join(str(report.get("task_slug") or "<unknown>").split()) or "<unknown>"
    run_ref = " ".join(
        str(report.get(id_key) or report.get("gen_id") or report.get("proof_id") or "<unknown>").split()
    ) or "<unknown>"

    if status == "rejected_integrity":
        items = [" ".join(str(x).split()) for x in (report.get("static_issues") or []) if str(x).strip()]
        detail = "; ".join(items) if items else "static integrity check failed"
    elif status == "rejected_gen_integrity":
        findings = (report.get("gen_integrity") or {}).get("findings") or []
        if findings:
            rules = sorted({
                " ".join(str(f.get("rule") or "unknown").split())
                for f in findings
                if isinstance(f, dict)
            })
            if rules:
                detail = f"generation integrity rejected ({len(findings)} finding(s): {', '.join(rules)})"
            else:
                detail = f"generation integrity rejected ({len(findings)} finding(s))"
        else:
            detail = "generation integrity rejected (missing or corrupt trajectory)"
    elif status == "failed_lint":
        items = [" ".join(str(x).split()) for x in (report.get("lint_errors") or []) if str(x).strip()]
        detail = "; ".join(items[-3:]) if items else "harbor lint failed"
    elif status == "failed_generation":
        items = [" ".join(str(x).split()) for x in (report.get("error_tail") or []) if str(x).strip()]
        detail = "; ".join(items[-3:]) if items else "generation failed"
    else:
        detail = "unexpected non-passed status"

    detail = " ".join(detail.split())
    if len(detail) > 300:
        detail = detail[:297] + "..."
    return f"benchmark run failed (status={status_label}) for {task_slug} ({run_ref}): {detail}"


def _print_report_summary(report: dict[str, Any], *, id_key: str = "gen_id") -> None:
    print(f"{id_key}={report[id_key]} task_slug={report['task_slug']} status={report['status']} "
          f"proof_passed={report['proof']['passed']} advisories={len(report['solvability_warnings'])}")
    if report.get("metrics"):
        proof = report.get("proof") or {}
        metrics = report["metrics"]
        if metrics.get("schema_version") == 2:
            metrics = metrics["metrics"]
        summary = []
        for m_name, m_entry in metrics.items():
            item = {
                "name": m_name,
                "description": m_entry.get("description", ""),
                "tests": list(m_entry.get("tests", [])),
            }
            for case in ("good", "weak", "nop"):
                row = proof.get(case) or {}
                # Keep marked absences out of the numeric summary. The proof retains the marker.
                if f"missing_observation.{m_name}" not in row or f"metric.{m_name}" in row:
                    item[case] = row.get(f"metric.{m_name}")
            summary.append(item)
        print("metrics_json=" + json.dumps(summary, separators=(",", ":"), sort_keys=True))
    sys.stdout.flush()


def main(argv: list[str] | None = None) -> None:
    p = build_parser()
    a = p.parse_args(argv)
    mode = (a.mode or "generate").strip()
    if mode == "prove_uploaded":
        if not a.proof_id.strip():
            p.error("--proof-id is required when --mode prove_uploaded")
        raw_task_dir = a.task_dir.strip()
        if not raw_task_dir:
            p.error("--task-dir is required when --mode prove_uploaded")
        staging_vol = Path(a.staging_volume) if a.staging_volume else None
        resolved_task_dir = resolve_allowed_uploaded_task_dir(
            raw_task_dir,
            code_dir=Path(a.code_dir),
            volume_root=Path(a.volume),
            staging_volume=staging_vol,
        )
        report = prove_uploaded_task(
            volume_root=Path(a.volume), code_dir=Path(a.code_dir), task_dir=resolved_task_dir,
            proof_id=a.proof_id.strip(), task_slug=a.task_slug, model=a.model,
            trial_secret=a.trial_secret, trial_client_id=a.trial_client_id,
            image_schema=a.image_schema or None,
            staging_volume=staging_vol,
        )
        _print_report_summary(report, id_key="proof_id")
        if report.get("status") != "passed":
            raise RuntimeError(_format_failure_reason(report, id_key="proof_id"))
        return
    if mode != "generate":
        p.error(f"invalid --mode {mode!r}: expected 'generate' or 'prove_uploaded'")
    for req_name, req_val in (
        ("--primary-example-id", a.primary_example_id),
        ("--gen-id", a.gen_id),
        ("--developer-settings", a.developer_settings),
    ):
        if not req_val.strip():
            p.error(f"{req_name} is required when --mode generate")
    extra = [s.strip() for s in a.example_ids.split(",") if s.strip()]
    report = generate_and_prove(
        volume_root=Path(a.volume), code_dir=Path(a.code_dir), primary_example_id=a.primary_example_id,
        example_ids=extra or [a.primary_example_id], gen_id=a.gen_id, task_slug=a.task_slug, model=a.model,
        trial_secret=a.trial_secret, trial_client_id=a.trial_client_id, developer_settings=a.developer_settings,
        policy_tier=a.policy_tier or None, policy_tier_kwargs=a.policy_tier_kwarg,
        agent_version=a.agent_version or None, image_schema=a.image_schema or None,
        work_type=a.work_type, suite_goal=a.suite_goal, metrics_json=a.metrics_json,
    )
    _print_report_summary(report, id_key="gen_id")
    if report.get("status") != "passed":
        raise RuntimeError(_format_failure_reason(report, id_key="gen_id"))
    return


if __name__ == "__main__":
    main()
