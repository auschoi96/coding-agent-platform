"""Tests for `cap_kit_evals.run` sys.path handling and one-time wheel submit script startup
(Job 24 / z-gaps.md item 10: every Job script AND every docs/skill one-time-submit script starts
cleanly under the built wheel's launcher with zero PYTHONPATH)."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import zipfile
from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[3]
JOBS_YML = REPO / "bundles" / "evals" / "resources" / "jobs.yml"
BUILD_WHEEL = REPO / "evals" / "harbor" / "build_wheel.py"
SCRIPT_RE = re.compile(r"\bevals/harbor/(?:cap_harbor/)?[a-zA-Z0-9_-]+\.py\b")
# Library-only modules (no CLI argparse/--help entry point) referenced in prose.
NON_CLI_SCRIPTS = frozenset({
    "evals/harbor/cap_harbor/arms.py",
    "evals/harbor/cap_harbor/codex_agent.py",
    "evals/harbor/cap_harbor/databricks_sandbox.py",
    "evals/harbor/cap_harbor/mcp_gate.py",
    "evals/harbor/cap_harbor/plain_yaml.py",
    "evals/harbor/build_wheel.py",
    "evals/harbor/fit_prices.py",
})


def _collect_job_wheel_scripts() -> set[str]:
    doc = yaml.safe_load(JOBS_YML.read_text(encoding="utf-8"))
    scripts: set[str] = set()
    for job in (doc.get("resources") or {}).get("jobs", {}).values():
        for task in job.get("tasks") or []:
            pwt = task.get("python_wheel_task")
            if isinstance(pwt, dict) and pwt.get("package_name") == "cap_kit_evals":
                params = pwt.get("parameters") or []
                if params and isinstance(params[0], str) and params[0].endswith(".py"):
                    scripts.add(params[0])
    return scripts


def _collect_doc_and_skill_submit_scripts() -> set[str]:
    scripts: set[str] = set()
    roots = [REPO / "docs", REPO / ".agents" / "skills"]
    for root in roots:
        if not root.is_dir():
            continue
        for md in sorted(root.rglob("*.md")):
            if "evidence" in md.parts:
                continue
            text = md.read_text(encoding="utf-8", errors="replace")
            for match in SCRIPT_RE.findall(text):
                if match not in NON_CLI_SCRIPTS and (REPO / match).is_file():
                    scripts.add(match)
    return scripts


def _build_and_extract_wheel(tmp_path: Path) -> Path:
    out_dir = tmp_path / "dist"
    proc = subprocess.run(
        [sys.executable, str(BUILD_WHEEL), "--repo", str(REPO), "--out", str(out_dir)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"build_wheel failed: {proc.stderr or proc.stdout}"
    wheels = sorted(out_dir.glob("cap_kit_evals-*.whl"))
    assert len(wheels) == 1
    site_dir = tmp_path / "site"
    with zipfile.ZipFile(wheels[0]) as zf:
        zf.extractall(site_dir)
    return site_dir


def test_every_job_and_doc_submit_script_starts_under_wheel_launcher(tmp_path: Path):
    """Every script invoked by jobs.yml OR documented for one-time wheel submit (incl. mcp_extract.py and
    known_answer.py) imports `cap_harbor` and prints `--help` cleanly under `cap_kit_evals.run()`."""
    site_dir = _build_and_extract_wheel(tmp_path)
    job_scripts = _collect_job_wheel_scripts()
    doc_scripts = _collect_doc_and_skill_submit_scripts()
    all_scripts = sorted(job_scripts | doc_scripts)

    assert "evals/harbor/cap_harbor/mcp_extract.py" in doc_scripts
    assert "evals/harbor/cap_harbor/known_answer.py" in job_scripts
    assert len(all_scripts) >= 12

    clean_env = {"HOME": os.environ.get("HOME", str(tmp_path)), "PATH": "/usr/bin:/bin"}
    # Stub only Databricks-runtime-only packages (`mlflow`, `pyspark`) if absent in the local venv;
    # NEVER stub `cap_harbor` or stdlib so every internal package import is proven via the wheel launcher.
    launcher = (
        "import importlib.util, sys, types; "
        "exec('''\n"
        "class _StubMod(types.ModuleType):\n"
        "    def __getattr__(self, name):\n"
        "        return _StubMod(f'{self.__name__}.{name}')\n"
        "for _root, _subs in (('mlflow', ('mlflow', 'mlflow.genai', 'mlflow.genai.datasets')), ('pyspark', ('pyspark', 'pyspark.sql', 'pyspark.sql.functions', 'pyspark.sql.types'))):\n"
        "    if importlib.util.find_spec(_root) is None:\n"
        "        for _m in _subs:\n"
        "            sys.modules[_m] = _StubMod(_m)\n"
        "'''); "
        f"sys.path.insert(0, {str(site_dir)!r}); "
        "import cap_kit_evals; "
        "cap_kit_evals.run()"
    )
    for script in all_scripts:
        proc = subprocess.run(
            [sys.executable, "-I", "-c", launcher, script, "--help"],
            env=clean_env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        assert proc.returncode == 0, (
            f"cap_kit_evals.run failed to start {script!r} (rc={proc.returncode}):\n"
            f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
        assert "usage:" in proc.stdout.lower(), f"{script} --help missing usage output"


def test_mcp_extract_and_known_answer_start_directly_without_pythonpath(tmp_path: Path):
    """Top-of-file sys.path guards let mcp_extract.py and known_answer.py start even outside cap_kit_evals.run."""
    clean_env = {"HOME": os.environ.get("HOME", str(tmp_path)), "PATH": "/usr/bin:/bin"}
    for rel in (
        "evals/harbor/cap_harbor/mcp_extract.py",
        "evals/harbor/cap_harbor/known_answer.py",
    ):
        proc = subprocess.run(
            [sys.executable, "-I", str(REPO / rel), "--help"],
            env=clean_env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        assert proc.returncode == 0, f"direct launch failed for {rel}: {proc.stderr or proc.stdout}"
        assert "usage:" in proc.stdout.lower(), rel
