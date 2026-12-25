"""Job-shaped sys.path pin tests for every python_wheel_task entry in bundles/**/resources/*.yml.

cap_kit_evals.run() puts only the invoked script's parent directory on sys.path (evals/harbor/cap_kit_evals/__init__.py:48).
For scripts under evals/harbor/cap_harbor/, cap_harbor is one directory up and is NOT importable until the script itself
inserts --code-dir or Path(__file__).resolve().parent.parent before any `cap_harbor` / `gate` import.

In-process pytest runs hide this bug because conftest.py adds evals/harbor to sys.path. Every test here executes the real
script in a fresh isolated subprocess (`python -I`, cap_harbor unimportable before launch) past argparse into its cap_harbor
import path. Zero network, zero Sandboxes, zero real volumes.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

HARBOR_DIR = Path(__file__).resolve().parents[2] / "evals" / "harbor"
REPO_ROOT = HARBOR_DIR.parents[1]
BUNDLES_DIR = REPO_ROOT / "bundles"

# Subprocess harness mirroring cap_kit_evals.run() (sys.path has only script.parent) while stubbing only Databricks-runtime
# libraries (mlflow, pyspark) that do not exist in the local test venv. Never stubs cap_harbor or gate.
_STUBBED_JOB_RUNNER = """
import importlib.util, os, runpy, sys, types

if importlib.util.find_spec("cap_harbor") is not None:
    sys.exit("PRECONDITION: cap_harbor is importable before the Job's own path setup")


class _StubAttr:
    def __init__(self, name="stub"):
        self._name = name
    def __getattr__(self, item):
        return _StubAttr(f"{self._name}.{item}")
    def __call__(self, *args, **kwargs):
        raise RuntimeError(f"stubbed runtime call: {self._name}")


def _install_runtime_stubs():
    for mod_name in (
        "mlflow",
        "mlflow.genai",
        "mlflow.genai.databricks",
        "mlflow.genai.databricks.review_queues",
        "pyspark",
        "pyspark.sql",
        "pyspark.sql.functions",
        "pyspark.sql.window",
        "pyspark.sql.types",
    ):
        m = types.ModuleType(mod_name)
        if mod_name == "pyspark.sql":
            m.SparkSession = _StubAttr("SparkSession")
            m.Window = _StubAttr("Window")
            m.functions = _StubAttr("functions")
        elif mod_name == "pyspark.sql.functions":
            m.__getattr__ = lambda name: _StubAttr(f"F.{name}")
        elif mod_name == "mlflow":
            m.set_tracking_uri = _StubAttr("mlflow.set_tracking_uri")
            m.set_experiment = _StubAttr("mlflow.set_experiment")
        sys.modules[mod_name] = m


_install_runtime_stubs()
script = sys.argv[1]
sys.argv = [script, *sys.argv[2:]]
sys.path.insert(0, os.path.dirname(script))
try:
    runpy.run_path(script, run_name="__main__")
except SystemExit as exc:
    if exc.code not in (0, None):
        raise
except RuntimeError as exc:
    # Reaching a stubbed Spark/MLflow runtime call means all script imports before it succeeded.
    if not str(exc).startswith("stubbed runtime call:"):
        raise
if importlib.util.find_spec("cap_harbor") is None:
    sys.exit(f"POSTCONDITION: {script} exited without making cap_harbor importable on sys.path")
"""


def _discover_wheel_scripts() -> list[str]:
    """Return every unique python_wheel_task script path declared under bundles/**/*.yml."""
    found: set[str] = set()
    for yml_path in sorted(BUNDLES_DIR.rglob("*.yml")):
        text = yml_path.read_text(encoding="utf-8")
        if "python_wheel_task" not in text:
            continue
        doc = yaml.safe_load(text) or {}
        jobs = (doc.get("resources") or {}).get("jobs") or {}
        for job in jobs.values():
            if not isinstance(job, dict):
                continue
            for task in job.get("tasks") or []:
                pwt = task.get("python_wheel_task") if isinstance(task, dict) else None
                if not isinstance(pwt, dict):
                    continue
                params = pwt.get("parameters") or []
                if params and isinstance(params[0], str) and params[0].endswith(".py"):
                    found.add(params[0])
    return sorted(found)


def _harmless_job_args(script_rel: str, tmp_path: Path) -> list[str]:
    """Return harmless Job-shaped CLI args that drive `script_rel` past argparse into its cap_harbor import path."""
    vol = tmp_path / "vol"
    vol.mkdir(exist_ok=True)
    cassettes = tmp_path / "cassettes"
    cassettes.mkdir(exist_ok=True)
    args_by_script: dict[str, list[str]] = {
        "evals/harbor/cap_harbor/reader_controller.py": ["--help"],
        "evals/harbor/cap_harbor/reader_registration.py": ["--help"],
        "evals/harbor/cap_harbor/reader_watch.py": ["--help"],
        "evals/harbor/wait_for_deploy.py": ["--help"],
        "evals/harbor/harbor_job.py": ["--help"],
        "evals/harbor/log_run.py": ["--help"],
        "evals/harbor/gate.py": ["--help"],
        "evals/harbor/cap_harbor/integrity.py": ["--volume", str(vol), "--code-dir", str(HARBOR_DIR)],
        "evals/harbor/cap_harbor/review.py": [
            "--volume", str(vol), "--code-dir", str(HARBOR_DIR),
            "--integrity-table", "c.cap_evals.harbor_integrity",
            "--dataset", "c.cap_evals.integrity_review",
            "--experiment", "/Users/test/cap-evals",
        ],
        "evals/harbor/cap_harbor/quality.py": ["--volume", str(vol), "--code-dir", str(HARBOR_DIR)],
        "evals/harbor/cap_harbor/results.py": ["--help"],
        "evals/harbor/cap_harbor/session_review.py": [
            "--code-dir", str(HARBOR_DIR),
            "--sessions-view", "c.cap_obs.agent_sessions",
            "--turns-view", "c.cap_traces.agent_turns",
            "--print",
        ],
        "evals/harbor/cap_harbor/faithfulness.py": [
            "--run-id", "job-1", "--trials-table", "c.cap_evals.harbor_trials",
            "--volume", str(vol), "--code-dir", str(HARBOR_DIR),
            "--dataset", "c.cap_evals.faithfulness_review",
            "--experiment", "/Users/test/cap-evals", "--dry-run", "true",
        ],
        "evals/harbor/cap_harbor/known_answer.py": [
            "--code-dir", str(HARBOR_DIR), "--volume", str(vol),
            "--suite", "suites/smoke.yaml", "--check-id", "job-597424460831915",
            "--job-run-id", "597424460831915", "--dry-run", "true",
        ],
        "evals/harbor/cap_harbor/session_intake.py": [
            "--volume", str(vol), "--table", "c.cap_evals.benchmark_examples",
            "--cassettes-volume", str(cassettes), "--dry-run",
        ],
        "evals/harbor/cap_harbor/benchmark_gen.py": [
            "--code-dir", str(HARBOR_DIR), "--volume", str(vol),
            "--primary-example-id", "ex-missing", "--gen-id", "gen-path-1",
            "--task-slug", "path-check", "--model", "anthropic/c.cap_gateway.coding_default",
            "--trial-secret", "unused", "--trial-client-id", "unused", "--developer-settings", "{}",
        ],
        "evals/harbor/cap_harbor/draft_change.py": ["--help"],
        "evals/harbor/cap_harbor/plan_suite.py": ["--help"],
        "evals/harbor/cap_harbor/judge.py": [
            "--code-dir", str(HARBOR_DIR), "--catalog", "c", "--dry-run", "true",
        ],
    }
    if script_rel not in args_by_script:
        raise AssertionError(
            f"new python_wheel_task script {script_rel!r} added to bundles/ without a Job-shaped sys.path probe entry"
        )
    return args_by_script[script_rel]


def test_known_answer_job_dry_run_with_wheel_sys_path(tmp_path: Path, run_like_job) -> None:
    """Reproduce live cap-known-answer dry run 597424460831915 under cap_kit_evals.run()'s sys.path."""
    vol = tmp_path / "harbor_runs"
    vol.mkdir()
    proc = run_like_job(
        HARBOR_DIR / "cap_harbor" / "known_answer.py",
        "--code-dir", str(HARBOR_DIR),
        "--volume", str(vol),
        "--suite", "suites/smoke.yaml",
        "--check-id", "job-597424460831915",
        "--job-run-id", "597424460831915",
        "--dry-run", "true",
    )
    assert proc.returncode == 0, f"stderr:\n{proc.stderr[-1500:]}\nstdout:\n{proc.stdout[-500:]}"
    assert "ModuleNotFoundError" not in proc.stderr
    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    assert lines, "known_answer.py --dry-run=true printed no JSON summary"
    payload = json.loads(lines[-1])
    assert payload["dry_run"] is True
    assert payload["suite"] == "suites/smoke.yaml"
    assert payload["check_id"] == "job-597424460831915"
    assert len(payload["suite_digest"]) == 64


def test_discovered_wheel_scripts_match_bundles() -> None:
    scripts = _discover_wheel_scripts()
    assert len(scripts) >= 16
    assert "evals/harbor/cap_harbor/known_answer.py" in scripts
    for rel in scripts:
        assert (REPO_ROOT / rel).is_file(), f"missing python_wheel_task script {rel}"


@pytest.mark.parametrize("script_rel", _discover_wheel_scripts())
def test_every_wheel_job_script_can_import_cap_harbor(tmp_path: Path, script_rel: str) -> None:
    """Class pin: every python_wheel_task script in bundles/ must survive cap_kit_evals.run()'s sys.path without
    failing `import cap_harbor` or `import gate`."""
    script = REPO_ROOT / script_rel
    args = _harmless_job_args(script_rel, tmp_path)
    proc = subprocess.run(
        [sys.executable, "-I", "-c", _STUBBED_JOB_RUNNER, str(script), *args],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=60,
        env={"PATH": os.environ.get("PATH", ""), "HOME": str(tmp_path)},
    )
    combined = proc.stderr + "\n" + proc.stdout
    assert "PRECONDITION:" not in combined, combined
    assert "No module named 'cap_harbor'" not in combined, (
        f"{script_rel} failed to import cap_harbor under cap_kit_evals.run()'s sys.path:\n{proc.stderr[-1500:]}"
    )
    assert "No module named 'gate'" not in combined, (
        f"{script_rel} failed to import gate under cap_kit_evals.run()'s sys.path:\n{proc.stderr[-1500:]}"
    )
    # results.py does not import cap_harbor on --help (its gate import in resolve_canaries is pinned separately below).
    if script_rel != "evals/harbor/cap_harbor/results.py":
        assert "POSTCONDITION:" not in combined, (
            f"{script_rel} exited without making cap_harbor importable:\n{proc.stderr[-1500:]}"
        )


def test_results_resolve_canaries_imports_gate_with_wheel_sys_path(tmp_path: Path) -> None:
    """G-1 pin: results.py's post-argparse resolve_canaries() must add code_dir before `from gate import` under
    cap_kit_evals.run()'s sys.path (only cap_harbor/ on sys.path)."""
    script = HARBOR_DIR / "cap_harbor" / "results.py"
    probe = (
        "import importlib.util, os, runpy, sys\n"
        "if importlib.util.find_spec('cap_harbor') is not None or importlib.util.find_spec('gate') is not None:\n"
        "    sys.exit('PRECONDITION: cap_harbor or gate already importable')\n"
        "script, code_dir = sys.argv[1], sys.argv[2]\n"
        "sys.path.insert(0, os.path.dirname(script))\n"
        "ns = runpy.run_path(script)\n"
        "canaries = ns['resolve_canaries'](code_dir, 'suites/calibrated.yaml', ['extract-elf'])\n"
        "assert isinstance(canaries, set)\n"
        "if importlib.util.find_spec('gate') is None:\n"
        "    sys.exit('POSTCONDITION: gate still not importable after resolve_canaries')\n"
    )
    proc = subprocess.run(
        [sys.executable, "-I", "-c", probe, str(script), str(HARBOR_DIR)],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=60,
        env={"PATH": os.environ.get("PATH", ""), "HOME": str(tmp_path)},
    )
    assert proc.returncode == 0, f"stderr:\n{proc.stderr[-1500:]}\nstdout:\n{proc.stdout[-500:]}"
    assert "No module named" not in proc.stderr
