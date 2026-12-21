"""Systemic guard: every python_wheel_task in bundles/evals/resources/*.yml must parse its own DEFAULT Job parameters.

Substitutes each Job's declared default parameters, bundle variable defaults from bundles/evals/databricks.yml,
runtime placeholders, and @kit into the task's argv, checks for undeclared {{job.parameters.*}} references,
and runs the script's real argparse in an isolated subprocess (stubbing only mlflow and pyspark, stopping right
after the first parse_args / parse_known_args call). Catches empty-default numeric flag crashes (argparse rc 2)
and parameter/flag drift before deployment.
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[2]
HARBOR_DIR = REPO / "evals" / "harbor"
if str(HARBOR_DIR) not in sys.path:
    sys.path.insert(0, str(HARBOR_DIR))

import cap_kit_evals  # noqa: E402

EVALS_BUNDLE_DIR = REPO / "bundles" / "evals"
EVALS_RESOURCES_DIR = EVALS_BUNDLE_DIR / "resources"

_PLACEHOLDER_VARS = {
    "kit_commit": "0" * 40,
    "catalog": "cat",
    "environment": "prod",
    "kit_folder": "/Workspace/Users/smoke/kit",
    "eval_application_id": "00000000-0000-0000-0000-000000000000",
    "trial_application_id": "11111111-1111-1111-1111-111111111111",
    "trial_secret": "cat.cap_secrets.cap_trial_oauth",
    "integrity_reviewers": "reviewer@example.com",
    "session_reviewers": "reviewer@example.com",
    "notification_email": "alerts@example.com",
}
_RUNTIME_PLACEHOLDERS = {
    "job.run_id": "111",
    "task.run_id": "222",
    "job.trigger.type": "one_time",
    "job.id": "333",
    "job.start_time.iso_datetime": "2026-12-05T00:00:00Z",
}

_HARNESS_TEMPLATE = r"""
import argparse, importlib.abc, importlib.machinery, os, runpy, sys, types

class _Stub(types.ModuleType):
    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        return _Stub(self.__name__ + "." + name)
    def __call__(self, *a, **k):
        return _Stub(self.__name__ + "()")

class _StubFinder(importlib.abc.MetaPathFinder, importlib.abc.Loader):
    STUBS = ("mlflow", "pyspark")
    def find_spec(self, name, path, target=None):
        if name.split(".")[0] in self.STUBS:
            return importlib.machinery.ModuleSpec(name, self, is_package=True)
        return None
    def create_module(self, spec):
        m = _Stub(spec.name)
        m.__path__ = []
        return m
    def exec_module(self, module):
        pass

sys.meta_path.append(_StubFinder())
_orig_pa = argparse.ArgumentParser.parse_args
_orig_pk = argparse.ArgumentParser.parse_known_args

def _stop(ns):
    print("ARGV_SMOKE_PARSED")
    sys.stdout.flush()
    raise SystemExit(0)

def _pa(self, args=None, namespace=None):
    return _stop(_orig_pa(self, args, namespace))

def _pk(self, args=None, namespace=None):
    return _stop(_orig_pk(self, args, namespace))

argparse.ArgumentParser.parse_args = _pa
argparse.ArgumentParser.parse_known_args = _pk

script = sys.argv[1]
sys.argv = sys.argv[1:]
sys.path.insert(0, os.path.dirname(script))
sys.path.insert(1, HARBOR_DIR)
runpy.run_path(script, run_name="__main__")
print("ARGV_SMOKE_NO_PARSE")
"""


def _bundle_vars() -> dict[str, str]:
    vars_map = dict(_PLACEHOLDER_VARS)
    doc = yaml.safe_load((EVALS_BUNDLE_DIR / "databricks.yml").read_text(encoding="utf-8")) or {}
    for k, v in (doc.get("variables") or {}).items():
        if isinstance(v, dict) and v.get("default") is not None and not isinstance(v.get("default"), (dict, list)):
            vars_map.setdefault(k, str(v["default"]))
    return vars_map


def _substitute(raw: str, job_params: dict[str, str], bundle_vars: dict[str, str]) -> str:
    text = re.sub(
        r"\{\{job\.parameters\.([A-Za-z0-9_]+)\}\}",
        lambda m: job_params[m.group(1)] if m.group(1) in job_params else f"<undeclared:{m.group(1)}>",
        raw,
    )
    for k, v in _RUNTIME_PLACEHOLDERS.items():
        text = text.replace("{{" + k + "}}", v)
    text = re.sub(
        r"\$\{var\.([A-Za-z0-9_]+)\}",
        lambda m: bundle_vars.get(m.group(1), f"VAR_{m.group(1)}"),
        text,
    )
    return cap_kit_evals.expand(text, REPO)


def _collect_wheel_tasks() -> list[tuple[str, str, list[str]]]:
    bundle_vars = _bundle_vars()
    tasks: list[tuple[str, str, list[str]]] = []
    for yml_path in sorted(EVALS_RESOURCES_DIR.glob("*.yml")):
        doc = yaml.safe_load(yml_path.read_text(encoding="utf-8")) or {}
        jobs = ((doc.get("resources") or {}).get("jobs") or {})
        for job_name, job in sorted(jobs.items()):
            params = {p["name"]: str(p.get("default", "")) for p in (job.get("parameters") or [])}
            for task in job.get("tasks") or []:
                pwt = task.get("python_wheel_task")
                if not pwt or pwt.get("entry_point") != "run":
                    continue
                argv = [_substitute(str(a), params, bundle_vars) for a in (pwt.get("parameters") or [])]
                tasks.append((job_name, str(task["task_key"]), argv))
    return tasks


_WHEEL_TASKS = _collect_wheel_tasks()
_HARNESS = _HARNESS_TEMPLATE.replace("HARBOR_DIR", repr(str(REPO / "evals" / "harbor")))


def test_evals_jobs_wheel_tasks_discovered():
    assert len(_WHEEL_TASKS) >= 10
    assert any(j == "cap_plan_suite" for j, _, _ in _WHEEL_TASKS)


def test_no_wheel_task_arg_embeds_at_kit_after_equals():
    """cap_kit_evals.expand() only expands standalone '@kit' or '@kit/...' tokens; '--flag=@kit/...' stays literal."""
    offenders: list[str] = []
    for yml_path in sorted(EVALS_RESOURCES_DIR.glob("*.yml")):
        doc = yaml.safe_load(yml_path.read_text(encoding="utf-8")) or {}
        jobs = ((doc.get("resources") or {}).get("jobs") or {})
        for job_name, job in sorted(jobs.items()):
            for task in job.get("tasks") or []:
                pwt = task.get("python_wheel_task")
                if not pwt or pwt.get("entry_point") != "run":
                    continue
                for arg in pwt.get("parameters") or []:
                    if "=@kit" in str(arg):
                        offenders.append(f"{yml_path.name}:{job_name}.{task['task_key']}: {arg}")
    assert not offenders, (
        "python_wheel_task.parameters must pass @kit/... as a separate argument (not --flag=@kit/...): "
        f"{offenders}"
    )


def _extract_code_dir_values(argv: list[str]) -> list[str]:
    values: list[str] = []
    for idx, arg in enumerate(argv):
        if arg == "--code-dir":
            assert idx + 1 < len(argv), "dangling --code-dir flag with no value"
            values.append(argv[idx + 1])
        elif arg.startswith("--code-dir="):
            values.append(arg.split("=", 1)[1])
    return values


def _default_commands():
    # Expand every task first. Only byte-identical argument vectors (including
    # the entry script) share a subprocess. Keep each task visible on failure.
    commands: dict[tuple[str, ...], list[str]] = {}
    for job, task, argv in _WHEEL_TASKS:
        commands.setdefault(tuple(argv), []).append(f"{job}.{task}")
    return [pytest.param(", ".join(tasks), list(argv), id="+".join(tasks)) for argv, tasks in commands.items()]


@pytest.mark.parametrize("tasks,argv", _default_commands())
def test_job_wheel_task_default_argv_parses_cleanly(tasks: str, argv: list[str]):
    undeclared = [arg for arg in argv if "<undeclared:" in arg]
    assert not undeclared, f"{tasks} references undeclared job.parameters: {undeclared}"
    for code_dir_val in _extract_code_dir_values(argv[1:]):
        code_dir_path = Path(code_dir_val)
        assert not code_dir_val.startswith("@kit"), (
            f"{tasks} has unexpanded --code-dir value {code_dir_val!r}"
        )
        assert code_dir_path.is_dir(), (
            f"{tasks} --code-dir does not resolve to an existing directory: {code_dir_val!r}"
        )
    script = REPO / argv[0]
    assert script.is_file(), f"{tasks} entry script not found: {script}"
    proc = subprocess.run(
        [sys.executable, "-I", "-c", _HARNESS, str(script), *argv[1:]],
        capture_output=True,
        text=True,
        timeout=60,
        cwd=str(REPO),
        check=False,
    )
    assert proc.returncode == 0 and "ARGV_SMOKE_PARSED" in proc.stdout, (
        f"{tasks} ({argv[0]}) failed default-argv parse (rc={proc.returncode}):\n"
        f"stdout: {proc.stdout}\nstderr: {proc.stderr}"
    )


def test_substitute_delegates_to_real_cap_kit_evals_expand(monkeypatch: pytest.MonkeyPatch):
    """_substitute must call cap_kit_evals.expand directly so argv smoke cannot drift from wheel startup."""
    assert _substitute("@kit", {}, {}) == str(REPO)
    assert _substitute("@kit/evals/harbor", {}, {}) == str(REPO / "evals" / "harbor")
    assert _substitute("--x=@kit/evals/harbor", {}, {}) == "--x=@kit/evals/harbor"
    assert _substitute("--x={{job.parameters.p}}", {"p": "@kit/evals/harbor"}, {}) == "--x=@kit/evals/harbor"
    assert _substitute("{{job.parameters.p}}", {"p": "@kit/evals/harbor"}, {}) == str(REPO / "evals" / "harbor")

    seen: list[tuple[str, Path]] = []

    def _spy_expand(arg: str, root: Path) -> str:
        seen.append((arg, root))
        return f"SPY:{arg}"

    monkeypatch.setattr(cap_kit_evals, "expand", _spy_expand)
    assert _substitute("--x=@kit/evals/harbor", {}, {}) == "SPY:--x=@kit/evals/harbor"
    assert seen == [("--x=@kit/evals/harbor", REPO)]
