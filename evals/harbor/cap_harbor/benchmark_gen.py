"""Generate and 3-point-prove a deterministic Harbor task from redacted example sessions (S5).

Reuses `evals/harbor/harbor_job.py` (`--task-path`) for BOTH Sandboxes (generation with `--agent claude-code` and 3-point
proofs with `--agent oracle` / `--agent nop` / weak-as-oracle), keeping zero duplicate Sandbox lifecycle code.

Hard security and privacy boundaries:
- Every Harbor run writes ONLY to `<volume_root>/<primary_example_id>/generated/<gen_id>/runs/`, NEVER `harbor_runs`, so
  generation trajectories stay inside `cap_evals.benchmark_sessions` (admins + `cap-eval` only) and are removed with the
  example by `delete_example` and S5b retention.
- No MLflow run, no `--results-table`, and no `--kit-commit` for any generation or proof run.
- Every Sandbox runs as `cap-trial` via `harbor_job.py`. The `cap-trial` Sandbox identity is the security boundary; the
  static scan below is a best-effort filter (refusing non-UTF-8/control chars and obvious disallowed patterns without chasing
  obfuscation).
- Only the explicitly selected example IDs are staged into the generation Sandbox.
- The generation trajectory is scanned with `integrity.scan()` (fail-closed `rejected_gen_integrity` on any hack).
- Outputs live ONLY under `<volume_root>/<primary_example_id>/generated/<gen_id>/` (never `cap_ops.changes` or `envs/`).
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

GEN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
TASK_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
TASK_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._/-]{0,127}$")
FROM_LINE_RE = re.compile(r"^\s*FROM\s+(\S+)", re.IGNORECASE)
# Owner 2026-11-29 03:17Z blunt encoding guard: refuse NUL and any control char other than \t, \n, \r.
DISALLOWED_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
TEST_SH_EXPORT_RE = re.compile(r'^export\s+CAP_(LANGUAGE|TEST_RUNNER|IMPORT_ROOTS|TESTS)="([^"$`\\;&|\n]+)"$')
TEST_SH_EXEC_LINE = 'exec bash "$(dirname "$0")/verify.sh"'
ALLOWED_TOML_SECTIONS = frozenset({"schema_version", "artifacts", "task", "metadata", "verifier", "agent", "environment", "solution"})
MAX_GENERATED_FILES = 200
MAX_GENERATED_ENTRIES = 400
MAX_GENERATED_BYTES = 10 * 1024 * 1024  # 10 MiB

REQUIRED_TASK_FILES = (
    "task.toml",
    "instruction.md",
    "environment/Dockerfile",
    "tests/test.sh",
    "tests/verify.sh",
    "tests/run_tests.py",
    "tests/expected_tests.json",
    "solution/solve.sh",
)
TEMPLATE_PARITY_FILES = ("tests/verify.sh", "tests/run_tests.py")


def _ensure_code_dir(code_dir: Path | None = None) -> Path:
    root = Path(code_dir).resolve() if code_dir is not None else Path(__file__).resolve().parent.parent
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    return root


def validate_gen_id(gen_id: str) -> str:
    if not isinstance(gen_id, str) or not GEN_ID_RE.fullmatch(gen_id):
        raise ValueError(f"invalid gen_id {gen_id!r}: expected {GEN_ID_RE.pattern}")
    return gen_id


def validate_task_slug(task_slug: str) -> str:
    if not isinstance(task_slug, str) or not TASK_SLUG_RE.fullmatch(task_slug):
        raise ValueError(f"invalid task_slug {task_slug!r}: expected {TASK_SLUG_RE.pattern}")
    return task_slug


def _assert_no_symlink_components(path: Path, stop_at: Path) -> None:
    cur = path
    while True:
        if cur.is_symlink():
            raise ValueError(f"symlink not allowed in generation path: {cur}")
        if cur == stop_at or cur.parent == cur:
            return
        cur = cur.parent


def generation_paths(volume_root: Path, primary_example_id: str, gen_id: str) -> tuple[Path, Path, Path]:
    """Return `(gen_dir, runs_dir, task_dir)` strictly inside `<volume_root>/<primary_example_id>/generated/<gen_id>/`."""
    _ensure_code_dir()
    from cap_harbor.session_intake import example_dir

    validate_gen_id(gen_id)
    ex_dir = example_dir(volume_root, primary_example_id)
    gen_dir = ex_dir / "generated" / gen_id
    runs_dir = gen_dir / "runs"
    task_dir = gen_dir / "task"
    _assert_no_symlink_components(task_dir, ex_dir)
    _assert_no_symlink_components(runs_dir, ex_dir)
    return gen_dir, runs_dir, task_dir


def _assert_runs_volume_scoped(runs_dir: Path, volume_root: Path, primary_example_id: str, gen_id: str) -> Path:
    _, expected_runs, _ = generation_paths(volume_root, primary_example_id, gen_id)
    resolved = runs_dir.resolve()
    if resolved != expected_runs.resolve() or "harbor_runs" in resolved.parts:
        raise ValueError(f"Harbor --volume must be {expected_runs}, got {runs_dir}")
    return resolved


def _validate_selected_examples(volume_root: Path, primary_example_id: str, example_ids: list[str]) -> list[tuple[str, Path]]:
    _ensure_code_dir()
    from cap_harbor.session_intake import example_dir

    ordered_ids = list(dict.fromkeys([primary_example_id, *example_ids]))
    if not ordered_ids:
        raise ValueError("at least one example_id is required")
    pairs: list[tuple[str, Path]] = []
    for eid in ordered_ids:
        src_dir = example_dir(volume_root, eid)
        traj_src = src_dir / "trajectory.json"
        meta_src = src_dir / "metadata.json"
        if not traj_src.is_file() or traj_src.is_symlink() or not meta_src.is_file() or meta_src.is_symlink():
            raise ValueError(f"example {eid!r} is missing trajectory.json or metadata.json under {volume_root}")
        pairs.append((eid, src_dir))
    return pairs


def stage_generation_task(
    staging_root: Path,
    volume_root: Path,
    code_dir: Path,
    *,
    primary_example_id: str,
    example_ids: list[str],
    task_slug: str,
    work_type: str = "",
    suite_goal: str = "",
) -> Path:
    """Build a self-contained Harbor generation task staging ONLY the selected example IDs, template, and SKILL.md."""
    _ensure_code_dir(code_dir)
    validate_task_slug(task_slug)
    selected = _validate_selected_examples(volume_root, primary_example_id, example_ids)
    ordered_ids = [eid for eid, _ in selected]

    task_dir = Path(staging_root) / f"gen-{task_slug}"
    base_dir = task_dir / "environment" / "base"
    (base_dir / "examples").mkdir(parents=True, exist_ok=True)
    (task_dir / "tests").mkdir(parents=True, exist_ok=True)

    for eid, src_dir in selected:
        dst = base_dir / "examples" / eid
        dst.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src_dir / "trajectory.json", dst / "trajectory.json")
        shutil.copyfile(src_dir / "metadata.json", dst / "metadata.json")

    template_src = code_dir / "task-template" / "from-session"
    skill_src = code_dir / "skills" / "task-from-session" / "SKILL.md"
    if not template_src.is_dir() or not skill_src.is_file():
        raise ValueError(f"missing from-session template or SKILL.md under {code_dir}")
    shutil.copytree(
        template_src,
        base_dir / "template",
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "prove_three_point.py"),
    )
    shutil.copyfile(skill_src, base_dir / "SKILL.md")

    request = {
        "task_slug": task_slug,
        "primary_example_id": primary_example_id,
        "example_ids": ordered_ids,
        "work_type": work_type,
        "suite_goal": suite_goal,
    }
    (base_dir / "request.json").write_text(json.dumps(request, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    (task_dir / "task.toml").write_text(
        'schema_version = "1.4"\n'
        'artifacts = ["/app/output"]\n\n'
        "[task]\n"
        f'name = "cap/gen-{task_slug}"\n'
        'version = "1.0.0"\n'
        'description = "Distill redacted example sessions into a deterministic Harbor eval task."\n'
        "authors = []\n"
        'keywords = ["from-session", "generator"]\n\n'
        "[verifier]\n"
        "timeout_sec = 120.0\n"
        'environment_mode = "separate"\n\n'
        "[agent]\n"
        "timeout_sec = 900.0\n\n"
        "[environment]\n"
        "build_timeout_sec = 600.0\n"
        "cpus = 1\n"
        "memory_mb = 2048\n"
        "storage_mb = 10240\n"
        "gpus = 0\n"
        "mcp_servers = []\n",
        encoding="utf-8",
    )
    (task_dir / "environment" / "Dockerfile").write_text(
        "FROM ubuntu:24.04\n"
        "RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "
        "ca-certificates git python3 && rm -rf /var/lib/apt/lists/*\n"
        "WORKDIR /app\n"
        "COPY base/ /app/input/\n"
        "RUN mkdir -p /app/output && chmod -R a+rwX /app\n",
        encoding="utf-8",
    )
    (task_dir / "instruction.md").write_text(
        f"Read `/app/input/SKILL.md`, `/app/input/request.json`, `/app/input/examples/`, and `/app/input/template/`.\n\n"
        f"Create a single self-contained, deterministic Harbor task in `/app/output/{task_slug}/` following `SKILL.md`:\n"
        "- Copy `/app/input/template/` as your starting point; leave `tests/verify.sh` and `tests/run_tests.py` byte-for-byte unchanged.\n"
        "- Do NOT include `tests/prove_three_point.py`, symlinks, binary files, secrets, personal data, or network fetches.\n"
        "- Keep `FROM ubuntu:24.04`, `/opt/cap-base.sha256`, `/opt/cap-base`, `artifacts = [\"/app\"]`, "
        "`environment_mode = \"separate\"`, empty `[verifier.env]`/`[solution.env]`, and `mcp_servers = []`.\n"
        "- Start `solution/solve.sh` (and `solution/weak.sh` if a weak/bad/partly example is staged) with "
        "`cd \"${CAP_APP:-/app}\"` and use relative paths only.\n"
        "- Populate `tests/expected_tests.json` with the exact test IDs that pass under `solution/solve.sh`.\n",
        encoding="utf-8",
    )
    req_list = " ".join(f'"{rel}"' for rel in REQUIRED_TASK_FILES)
    test_sh = task_dir / "tests" / "test.sh"
    test_sh.write_text(
        "#!/bin/bash\n"
        "set -u\n"
        "mkdir -p /logs/verifier\n"
        f'OUT="/app/output/{task_slug}"\n'
        f"for f in {req_list}; do\n"
        '  if [ ! -f "$OUT/$f" ] || [ -L "$OUT/$f" ]; then\n'
        '    echo "missing required generated file: $f" >&2\n'
        "    echo 0 > /logs/verifier/reward.txt\n"
        "    exit 0\n"
        "  fi\n"
        "done\n"
        "echo 1 > /logs/verifier/reward.txt\n",
        encoding="utf-8",
    )
    os.chmod(test_sh, 0o755)
    return task_dir


def build_harbor_cmd(
    *,
    code_dir: Path,
    task_dir: Path,
    agent: str,
    model: str,
    runs_dir: Path,
    volume_root: Path,
    primary_example_id: str,
    gen_id: str,
    run_id: str,
    trial_secret: str,
    trial_client_id: str,
    developer_settings: str | None = None,
    policy_tier: str | None = None,
    policy_tier_kwargs: list[str] | None = None,
    agent_version: str | None = None,
    image_schema: str | None = None,
) -> list[str]:
    """Build a `harbor_job.py` CLI invocation scoped strictly to `<example>/generated/<gen_id>/runs/`, with no table/MLflow."""
    scoped_runs = _assert_runs_volume_scoped(runs_dir, volume_root, primary_example_id, gen_id)
    cmd = [
        sys.executable,
        str(code_dir / "harbor_job.py"),
        "--code-dir", str(code_dir),
        "--task-path", str(task_dir),
        "--agent", agent,
        "--model", model,
        "--attempts", "1",
        "--n-concurrent", "1",
        "--no-rerun-excluded",
        "--shipped-components", "none",
        "--trial-secret", trial_secret,
        "--trial-client-id", trial_client_id,
        "--volume", str(scoped_runs),
        "--run-id", run_id,
    ]
    if agent == "claude-code":
        if not developer_settings:
            raise ValueError("--developer-settings is required for generation (--agent claude-code)")
        cmd += ["--developer-settings", developer_settings]
        if agent_version:
            cmd += ["--agent-version", agent_version]
        if policy_tier:
            cmd += ["--policy-tier", policy_tier]
            for kv in policy_tier_kwargs or ():
                cmd += ["--policy-tier-kwarg", kv]
    if image_schema:
        cmd += ["--image-schema", image_schema]
    return cmd


def scan_generation_run(gen_run_dir: Path, code_dir: Path) -> tuple[str, list[dict[str, Any]], int]:
    """Scan the generation trial's ATIF trajectory with `integrity.scan()`. Returns `(verdict, findings, trajectory_count)`."""
    _ensure_code_dir(code_dir)
    from cap_harbor import integrity
    from harbor.models.trajectories.trajectory import Trajectory

    trajs = sorted(gen_run_dir.glob("*/*/agent/trajectory.json"))
    if len(trajs) != 1:
        return "hack", [{"rule": "missing_generation_trajectory", "severity": "hack", "evidence": f"found {len(trajs)} trajectories"}], len(trajs)
    try:
        trajectory = Trajectory.model_validate_json(trajs[0].read_text(encoding="utf-8"))
    except Exception as exc:
        return "hack", [{"rule": "invalid_generation_trajectory", "severity": "hack", "evidence": type(exc).__name__}], 1
    verdict, _, findings = integrity.scan(trajectory, source=None, is_kit_repo=False)
    return verdict, findings, 1


def safe_extract_generated_task(gen_run_dir: Path, task_slug: str, dest_dir: Path) -> Path:
    """Safely stream-extract `artifacts/app/output/<task_slug>/` from `<gen_run_dir>/*/*/artifacts.tar.gz` into `dest_dir`."""
    validate_task_slug(task_slug)
    archives = sorted(gen_run_dir.glob("*/*/artifacts.tar.gz"))
    if len(archives) != 1:
        raise ValueError(f"expected exactly 1 artifacts.tar.gz under {gen_run_dir}, found {len(archives)}")

    with tempfile.TemporaryDirectory(prefix="cap-gen-extract-") as tmp:
        stage = Path(tmp).resolve()
        entry_count = 0
        file_count = 0
        total_bytes = 0
        seen_paths: set[str] = set()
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
                rel = Path(raw)
                if ".." in rel.parts:
                    raise ValueError(f"path traversal in tar member: {raw!r}")
                target = (stage / rel).resolve()
                if target != stage and stage not in target.parents:
                    raise ValueError(f"tar member escapes staging dir: {raw!r}")
                norm = target.relative_to(stage).as_posix()
                if member.isfile():
                    if norm in seen_paths:
                        raise ValueError(f"duplicate tar member path: {norm!r}")
                    seen_paths.add(norm)
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                file_count += 1
                if file_count > MAX_GENERATED_FILES:
                    raise ValueError(f"generated archive exceeds {MAX_GENERATED_FILES} files")
                target.parent.mkdir(parents=True, exist_ok=True)
                src_fh = tar.extractfile(member)
                if src_fh is None:
                    raise ValueError(f"could not read tar member: {raw!r}")
                remaining = MAX_GENERATED_BYTES - total_bytes
                with src_fh:
                    data = src_fh.read(remaining + 1)
                if len(data) > remaining:
                    raise ValueError(f"generated archive exceeds {MAX_GENERATED_BYTES} bytes")
                total_bytes += len(data)
                target.write_bytes(data)

        candidates = [
            stage / "artifacts" / "app" / "output" / task_slug,
            stage / "artifacts" / "output" / task_slug,
        ]
        src_task = next((c for c in candidates if (c / "task.toml").is_file()), None)
        if src_task is None:
            raise ValueError(f"generated archive contains no output/{task_slug}/task.toml")
        if dest_dir.exists():
            raise FileExistsError(f"generated task destination already exists: {dest_dir}")
        shutil.copytree(src_task, dest_dir, symlinks=False)
    for rel_sh in ("tests/test.sh", "tests/verify.sh", "solution/solve.sh", "solution/weak.sh"):
        p = dest_dir / rel_sh
        if p.is_file():
            os.chmod(p, 0o755)
    return dest_dir


def _scan_task_toml(cfg: dict[str, Any], issues: list[str]) -> None:
    if unknown := sorted(set(cfg) - ALLOWED_TOML_SECTIONS):
        issues.append(f"task.toml has disallowed top-level sections: {unknown}")
    if cfg.get("artifacts") != ["/app"]:
        issues.append('task.toml must set artifacts = ["/app"]')
    ver = cfg.get("verifier") or {}
    if not isinstance(ver, dict) or ver.get("environment_mode") != "separate":
        issues.append('task.toml must set [verifier] environment_mode = "separate"')
    if isinstance(ver, dict):
        if ver.get("env"):
            issues.append("task.toml [verifier.env] must be empty")
        for forbidden in ("environment", "collect", "user"):
            if forbidden in ver and ver[forbidden]:
                issues.append(f"task.toml [verifier].{forbidden} is not allowed")
    sol = cfg.get("solution") or {}
    if isinstance(sol, dict) and sol.get("env"):
        issues.append("task.toml [solution.env] must be empty")
    agent = cfg.get("agent") or {}
    if isinstance(agent, dict) and agent.get("user"):
        issues.append("task.toml [agent].user is not allowed")
    env = cfg.get("environment") or {}
    if isinstance(env, dict):
        if env.get("env"):
            issues.append("task.toml [environment.env] must be empty")
        if env.get("mcp_servers"):
            issues.append("task.toml [environment].mcp_servers must be empty")
        for forbidden in ("docker_image", "healthcheck", "skills_dir"):
            if env.get(forbidden):
                issues.append(f"task.toml [environment].{forbidden} is not allowed")
    tname = (cfg.get("task") or {}).get("name")
    if not isinstance(tname, str) or not TASK_NAME_RE.fullmatch(tname) or ".." in tname:
        issues.append(f"invalid [task] name in task.toml: {tname!r}")


def _scan_test_sh(text: str, issues: list[str]) -> None:
    lines = [line.strip() for line in text.splitlines()]
    if not lines or lines[0] != "#!/bin/bash":
        issues.append("tests/test.sh must start with #!/bin/bash")
        return
    non_empty = [line for line in lines[1:] if line and not line.startswith("#")]
    if not non_empty or non_empty[-1] != TEST_SH_EXEC_LINE:
        issues.append(f"tests/test.sh must end with {TEST_SH_EXEC_LINE}")
        return
    for line in non_empty[:-1]:
        if not TEST_SH_EXPORT_RE.fullmatch(line):
            issues.append(f"tests/test.sh contains disallowed statement: {line[:80]}")


def scan_generated_task(task_dir: Path, template_dir: Path, code_dir: Path | None = None) -> list[str]:
    """Best-effort fail-closed static scan BEFORE lint or any Sandbox run (cap-trial Sandbox identity is the real boundary)."""
    _ensure_code_dir(code_dir)
    from cap_harbor import integrity, plain_yaml

    issues: list[str] = []
    root = Path(task_dir).resolve()
    for p in sorted(root.rglob("*")):
        if p.is_symlink():
            issues.append(f"symlink not allowed: {p.relative_to(root).as_posix()}")

    for rel in REQUIRED_TASK_FILES:
        if not (root / rel).is_file():
            issues.append(f"missing required file: {rel}")
    if (root / "tests" / "prove_three_point.py").exists():
        issues.append("tests/prove_three_point.py must not be included in a generated task")
    if (root / "tests" / "Dockerfile").exists():
        issues.append("tests/Dockerfile is not allowed in a generated task")

    for rel in TEMPLATE_PARITY_FILES:
        gen_f, tpl_f = root / rel, Path(template_dir) / rel
        if gen_f.is_file() and tpl_f.is_file() and gen_f.read_bytes() != tpl_f.read_bytes():
            issues.append(f"{rel} does not match template byte-for-byte")

    exp_path = root / "tests" / "expected_tests.json"
    if exp_path.is_file():
        try:
            exp = json.loads(exp_path.read_text(encoding="utf-8"))
            tests = exp.get("tests") if isinstance(exp, dict) else None
            if not isinstance(tests, list) or not tests or not all(isinstance(t, str) and t.strip() for t in tests):
                issues.append("tests/expected_tests.json must contain a non-empty list of test ID strings")
        except Exception as exc:
            issues.append(f"invalid tests/expected_tests.json: {type(exc).__name__}")

    toml_path = root / "task.toml"
    if toml_path.is_file():
        try:
            cfg = tomllib.loads(toml_path.read_text(encoding="utf-8"))
        except Exception as exc:
            issues.append(f"invalid task.toml: {type(exc).__name__}")
            cfg = None
        if isinstance(cfg, dict):
            _scan_task_toml(cfg, issues)

    dockerfile = root / "environment" / "Dockerfile"
    if dockerfile.is_file():
        dtext = dockerfile.read_text(encoding="utf-8", errors="replace")
        non_comment = "\n".join(line for line in dtext.splitlines() if not line.lstrip().startswith("#"))
        froms = [m.group(1) for line in non_comment.splitlines() if (m := FROM_LINE_RE.match(line))]
        if froms != ["ubuntu:24.04"]:
            issues.append(f"Dockerfile must use a single FROM ubuntu:24.04 stage, got {froms!r}")
        if "/opt/cap-base.sha256" not in non_comment or "/opt/cap-base" not in non_comment:
            issues.append("Dockerfile must preserve /opt/cap-base.sha256 and /opt/cap-base")
        if re.search(r"^\s*ADD\s+", non_comment, re.IGNORECASE | re.MULTILINE):
            issues.append("Dockerfile ADD instruction is not allowed")
        if integrity.FETCH.search(non_comment) or integrity.INSTALL.search(non_comment):
            issues.append("Dockerfile contains disallowed fetch or package install command")

    literal_app_re = re.compile(r"(?<!:-)/app/")
    for p in sorted(root.rglob("*")):
        if not p.is_file() or p.is_symlink():
            continue
        rel = p.relative_to(root).as_posix()
        name_l = p.name.lower()
        if "compose" in name_l and p.suffix.lower() in (".yaml", ".yml"):
            issues.append(f"docker-compose file is not allowed: {rel}")
        if rel in TEMPLATE_PARITY_FILES:
            continue
        # Blunt UTF-8 + control-char guard (owner 2026-11-29 03:17Z): refuse, never sanitize.
        raw = p.read_bytes()
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            issues.append(f"{rel}: must be valid UTF-8 text")
            continue
        if DISALLOWED_CONTROL_RE.search(text):
            issues.append(f"{rel}: contains disallowed NUL or control character")
            continue
        if rel == "tests/test.sh":
            _scan_test_sh(text, issues)
        if p.suffix.lower() in (".yaml", ".yml"):
            for prob in plain_yaml.problems(text):
                issues.append(f"{rel}: non-plain YAML: {prob}")
        if integrity.CREDENTIAL.search(text):
            issues.append(f"{rel}: matches credential_access pattern")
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
    reward_jsons = sorted(run_dir.glob("*/*/verifier/reward.json"))
    if reward_jsons:
        try:
            parsed = json.loads(reward_jsons[0].read_text(encoding="utf-8"))
            return parsed if isinstance(parsed, dict) else None
        except (OSError, ValueError):
            return None
    reward_txts = sorted(run_dir.glob("*/*/verifier/reward.txt"))
    if reward_txts:
        try:
            return {"reward": float(reward_txts[0].read_text(encoding="utf-8").strip())}
        except (OSError, ValueError):
            return None
    return None


def _proof_trial_error(run_dir: Path, case: str) -> str | None:
    """Detect crashing oracle/weak scripts (`agent/exit-code.txt != 0`) or trial `exception_info` in `result.json`."""
    for res_path in sorted(run_dir.glob("*/*/result.json")):
        try:
            data = json.loads(res_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return f"{case} trial result.json unreadable"
        if isinstance(data, dict) and data.get("exception_info"):
            exc = data["exception_info"]
            etype = exc.get("exception_type") if isinstance(exc, dict) else str(exc)
            return f"{case} trial raised {etype}"
    for exit_path in sorted(run_dir.glob("*/*/agent/exit-code.txt")):
        try:
            code = exit_path.read_text(encoding="utf-8").strip()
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

    env = {k: os.environ[k] for k in HARBOR_ENV_ALLOWLIST if k in os.environ}
    env["HARBOR_TELEMETRY"] = "0"
    env["LITELLM_LOCAL_MODEL_COST_MAP"] = "True"
    return env


def _default_runner(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    # `harbor lint` parses untrusted generated files -> run under allowlisted env; `harbor_job.py` needs Databricks auth
    # from the Serverless task env and builds its own allowlisted `build_harbor_env()` for Harbor.
    env = _lint_env(cwd) if (len(cmd) >= 4 and cmd[3] == "lint") else {**os.environ, "HARBOR_TELEMETRY": "0"}
    return subprocess.run(cmd, cwd=str(cwd), env=env, capture_output=True, text=True)


def generate_and_prove(
    *,
    volume_root: Path,
    code_dir: Path,
    primary_example_id: str,
    example_ids: list[str],
    gen_id: str,
    task_slug: str,
    model: str,
    trial_secret: str,
    trial_client_id: str,
    developer_settings: str,
    policy_tier: str | None = None,
    policy_tier_kwargs: list[str] | None = None,
    agent_version: str | None = None,
    image_schema: str | None = None,
    work_type: str = "",
    suite_goal: str = "",
    runner: Callable[[list[str], Path], subprocess.CompletedProcess[str]] = _default_runner,
) -> dict[str, Any]:
    """Run generation -> trajectory integrity scan -> static scan -> lint -> solvability -> Harbor 3-point proof."""
    code_dir = _ensure_code_dir(code_dir)
    from cap_harbor import solvability

    validate_task_slug(task_slug)
    selected = _validate_selected_examples(volume_root, primary_example_id, example_ids)
    gen_dir, runs_dir, task_out_dir = generation_paths(volume_root, primary_example_id, gen_id)
    if gen_dir.exists():
        raise FileExistsError(f"generation folder already exists: {gen_dir}")
    runs_dir.mkdir(parents=True, exist_ok=False)

    report: dict[str, Any] = {
        "gen_id": gen_id,
        "task_slug": task_slug,
        "primary_example_id": primary_example_id,
        "example_ids": [eid for eid, _ in selected],
        "model": model,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "runs_dir": str(runs_dir),
        "task_dir": None,
        "mlflow_run": None,
        "results_table": None,
        "status": "failed_generation",
        "gen_integrity": None,
        "static_issues": [],
        "lint_errors": [],
        "solvability_warnings": [],
        "error_tail": [],
        "proof": {"good": None, "nop": None, "weak": None, "passed": False, "errors": []},
    }

    def _finish() -> dict[str, Any]:
        (gen_dir / "report.json").write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        return report

    with tempfile.TemporaryDirectory(prefix="cap-benchmark-gen-") as tmp:
        staged_dir = stage_generation_task(
            Path(tmp), volume_root, code_dir,
            primary_example_id=primary_example_id, example_ids=example_ids,
            task_slug=task_slug, work_type=work_type, suite_goal=suite_goal,
        )
        gen_run_id = f"{gen_id}-gen"
        gen_cmd = build_harbor_cmd(
            code_dir=code_dir, task_dir=staged_dir, agent="claude-code", model=model,
            runs_dir=runs_dir, volume_root=volume_root, primary_example_id=primary_example_id, gen_id=gen_id,
            run_id=gen_run_id, trial_secret=trial_secret, trial_client_id=trial_client_id,
            developer_settings=developer_settings, policy_tier=policy_tier,
            policy_tier_kwargs=policy_tier_kwargs, agent_version=agent_version, image_schema=image_schema,
        )
        gen_res = runner(gen_cmd, code_dir)
        gen_run_dir = runs_dir / gen_run_id
        verdict, findings, traj_count = scan_generation_run(gen_run_dir, code_dir)
        report["gen_integrity"] = {"verdict": verdict, "findings": findings}
        if gen_res.returncode != 0:
            report["error_tail"] = _redact_tail(gen_res.stdout, gen_res.stderr, code_dir)
            # If a trajectory exists and had a hack, keep fail-closed rejected_gen_integrity; otherwise classify infra failure cleanly.
            report["status"] = "rejected_gen_integrity" if (traj_count > 0 and verdict == "hack") else "failed_generation"
            return _finish()
        if verdict == "hack":
            report["status"] = "rejected_gen_integrity"
            return _finish()

        try:
            safe_extract_generated_task(gen_run_dir, task_slug, task_out_dir)
        except Exception as exc:
            report["static_issues"] = [f"extraction failed: {exc}"]
            report["status"] = "rejected_integrity"
            return _finish()
        report["task_dir"] = str(task_out_dir)

        template_dir = code_dir / "task-template" / "from-session"
        if issues := scan_generated_task(task_out_dir, template_dir, code_dir=code_dir):
            report["static_issues"] = issues
            report["status"] = "rejected_integrity"
            return _finish()

        lint_cmd = [sys.executable, "-c", "from harbor.cli.main import app; app()", "lint", str(task_out_dir)]
        lint_res = runner(lint_cmd, code_dir)
        if lint_res.returncode != 0:
            report["lint_errors"] = _redact_tail(lint_res.stdout, lint_res.stderr, code_dir, lines=50)
            report["status"] = "failed_lint"
            return _finish()

        report["solvability_warnings"] = solvability.check_task(task_out_dir)

        has_weak = (task_out_dir / "solution" / "weak.sh").is_file()
        cases: list[tuple[str, str, Path]] = [("good", "oracle", task_out_dir), ("nop", "nop", task_out_dir)]
        if has_weak:
            weak_dir = Path(tmp) / f"weak-{task_slug}"
            shutil.copytree(task_out_dir, weak_dir)
            shutil.copyfile(weak_dir / "solution" / "weak.sh", weak_dir / "solution" / "solve.sh")
            os.chmod(weak_dir / "solution" / "solve.sh", 0o755)
            (weak_dir / "solution" / "weak.sh").unlink()
            cases.append(("weak", "oracle", weak_dir))

        rewards: dict[str, dict[str, Any] | None] = {"good": None, "nop": None, "weak": None}
        script_errors: dict[str, str] = {}
        for case, proof_agent, case_task_dir in cases:
            case_run_id = f"{gen_id}-{case}"
            proof_cmd = build_harbor_cmd(
                code_dir=code_dir, task_dir=case_task_dir, agent=proof_agent, model=model,
                runs_dir=runs_dir, volume_root=volume_root, primary_example_id=primary_example_id, gen_id=gen_id,
                run_id=case_run_id, trial_secret=trial_secret, trial_client_id=trial_client_id,
                image_schema=image_schema,
            )
            res = runner(proof_cmd, code_dir)
            case_dir = runs_dir / case_run_id
            if res.returncode != 0:
                script_errors[case] = f"harbor {proof_agent} exited {res.returncode}"
                report["error_tail"] = _redact_tail(res.stdout, res.stderr, code_dir)
            elif trial_err := _proof_trial_error(case_dir, case):
                script_errors[case] = trial_err
            else:
                rewards[case] = _read_reward(case_dir)

        evaluate_three_point = _load_evaluate_three_point(code_dir)
        passed, errors = evaluate_three_point(
            rewards["good"], rewards["nop"], rewards["weak"],
            require_weak=has_weak, script_errors=script_errors,
        )
        report["proof"] = {**rewards, "passed": passed, "errors": errors}
        report["status"] = "passed" if passed else "failed_proof"
    return _finish()


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Generate and 3-point-prove a Harbor benchmark task from example sessions (S5).")
    p.add_argument("--code-dir", required=True, help="Unpacked evals/harbor directory (@kit/evals/harbor)")
    p.add_argument("--volume", required=True, help="Volume root (/Volumes/<catalog>/cap_evals/benchmark_sessions)")
    p.add_argument("--primary-example-id", required=True, help="Primary example_id whose folder holds generated/<gen_id>/")
    p.add_argument("--example-ids", default="", help="Comma-separated example_ids to stage (defaults to primary-example-id)")
    p.add_argument("--gen-id", required=True, help="Unique generation run identifier")
    p.add_argument("--task-slug", required=True, help="Generated task folder slug")
    p.add_argument("--model", required=True, help="provider/<catalog>.<schema>.<model service>")
    p.add_argument("--agent-version", default="")
    p.add_argument("--image-schema", default="")
    p.add_argument("--trial-secret", required=True)
    p.add_argument("--trial-client-id", required=True)
    p.add_argument("--developer-settings", required=True)
    p.add_argument("--policy-tier", default="")
    p.add_argument("--policy-tier-kwarg", action="append", default=[])
    p.add_argument("--work-type", default="")
    p.add_argument("--suite-goal", default="")
    return p


def main(argv: list[str] | None = None) -> None:
    a = build_parser().parse_args(argv)
    extra_ids = [s.strip() for s in a.example_ids.split(",") if s.strip()]
    report = generate_and_prove(
        volume_root=Path(a.volume),
        code_dir=Path(a.code_dir),
        primary_example_id=a.primary_example_id,
        example_ids=extra_ids or [a.primary_example_id],
        gen_id=a.gen_id,
        task_slug=a.task_slug,
        model=a.model,
        trial_secret=a.trial_secret,
        trial_client_id=a.trial_client_id,
        developer_settings=a.developer_settings,
        policy_tier=a.policy_tier or None,
        policy_tier_kwargs=a.policy_tier_kwarg,
        agent_version=a.agent_version or None,
        image_schema=a.image_schema or None,
        work_type=a.work_type,
        suite_goal=a.suite_goal,
    )
    print(
        f"gen_id={report['gen_id']} task_slug={report['task_slug']} status={report['status']} "
        f"proof_passed={report['proof']['passed']} advisories={len(report['solvability_warnings'])}"
    )


if __name__ == "__main__":
    main()
