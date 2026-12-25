"""YAML-resolved parameter parity and CLI flag contract tests for `bundles/evals/resources/*.yml`.

Verifies across all eval Jobs (resolving YAML anchors/aliases such as `*gate_params`):
1. Every declared Job parameter in `parameters:` is wired via `{{job.parameters.<name>}}` in at least one task,
   and every `{{job.parameters.<name>}}` reference is declared in `parameters:`.
2. Every `python_wheel_task` script exists and accepts every `--flag` passed to it (checked via live `build_parser()`
   where exposed, and AST-extracted `add_argument(...)` option strings otherwise).
"""

from __future__ import annotations

import ast
import importlib.util
import re
from pathlib import Path
from typing import Any

import yaml

from conftest import HARBOR_DIR as HARBOR_ROOT, REPO as REPO_ROOT

EVALS_RESOURCES_DIR = REPO_ROOT / "bundles" / "evals" / "resources"
JOB_PARAM_REF_RE = re.compile(r"\{\{job\.parameters\.([a-zA-Z0-9_]+)\}\}")


def _load_eval_jobs(resources_dir: Path = EVALS_RESOURCES_DIR) -> dict[str, tuple[str, dict[str, Any]]]:
    """Load all Jobs from `resources_dir/*.yml` with YAML anchors/aliases resolved."""
    jobs: dict[str, tuple[str, dict[str, Any]]] = {}
    for yml in sorted(resources_dir.glob("*.yml")):
        doc = yaml.safe_load(yml.read_text(encoding="utf-8")) or {}
        for jkey, job in ((doc.get("resources") or {}).get("jobs") or {}).items():
            assert jkey not in jobs, f"duplicate job key {jkey!r} across {yml.name}"
            jobs[jkey] = (yml.name, job)
    return jobs


def test_codex_and_regression_allow_long_multi_arm_runs_without_job_retries():
    jobs = _load_eval_jobs()
    for key in ("cap_harbor_regression", "cap_harbor_codex"):
        harbor, = (t for t in jobs[key][1]["tasks"] if t["task_key"] == "harbor")
        assert harbor["timeout_seconds"] == 4 * 60 * 60
        assert harbor["max_retries"] == 0
        assert harbor["disable_auto_optimization"] is True


def _collect_wired_job_params(obj: Any) -> set[str]:
    wired: set[str] = set()
    if isinstance(obj, str):
        wired.update(JOB_PARAM_REF_RE.findall(obj))
    elif isinstance(obj, list):
        for item in obj:
            wired.update(_collect_wired_job_params(item))
    elif isinstance(obj, dict):
        for val in obj.values():
            wired.update(_collect_wired_job_params(val))
    return wired


def _check_job_param_parity(job: dict[str, Any]) -> tuple[list[str], list[str]]:
    """Return `(dead_declared, missing_declared)` parameter names for one Job spec."""
    declared = {
        p["name"]
        for p in (job.get("parameters") or [])
        if isinstance(p, dict) and isinstance(p.get("name"), str)
    }
    wired = _collect_wired_job_params(job.get("tasks") or [])
    return sorted(declared - wired), sorted(wired - declared)


def _extract_cli_flags(parameters: list[Any]) -> list[str]:
    """Extract unique CLI `--flag` names from `python_wheel_task.parameters[1:]`."""
    flags: list[str] = []
    for raw in parameters[1:]:
        if not isinstance(raw, str) or not raw.startswith("--"):
            continue
        flag = raw.split("=", 1)[0]
        if flag not in flags:
            flags.append(flag)
    return flags


def _extract_declared_argparse_flags(script_path: Path) -> set[str]:
    """Return all `--flag` option strings accepted by `script_path`.

    Uses `build_parser()._option_string_actions` when the module defines `build_parser()`, and falls back to AST
    extraction of `.add_argument(...)` string constants (including `for flag in (...): p.add_argument(flag)` loops)
    for scripts that construct `ArgumentParser` inline inside `main()`.
    """
    source = script_path.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(script_path))

    has_build_parser = any(isinstance(node, ast.FunctionDef) and node.name == "build_parser" for node in tree.body)
    if has_build_parser:
        rel = script_path.relative_to(HARBOR_ROOT)
        if rel.parts[0] == "cap_harbor":
            mod_name = "cap_harbor." + rel.stem
            mod = __import__(mod_name, fromlist=["build_parser"])
        else:
            spec = importlib.util.spec_from_file_location(f"_parity_{rel.stem}", script_path)
            assert spec is not None and spec.loader is not None
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
        parser = mod.build_parser()
        return {opt for opt in parser._option_string_actions if opt.startswith("--")}

    # Inline ArgumentParser scripts: gather direct add_argument("--foo", ...) calls, BooleanOptionalAction `--no-`
    # pairs, and `for var in ("--a", "--b"): p.add_argument(var, ...)` loops.
    flags: set[str] = set()
    loop_vars: dict[str, set[str]] = {}

    def _add_opt(opt: str, *, is_bool_optional: bool = False) -> None:
        if opt.startswith("--"):
            flags.add(opt)
            if is_bool_optional:
                flags.add(f"--no-{opt[2:]}")

    def _is_bool_opt_call(call: ast.Call) -> bool:
        for kw in call.keywords:
            if kw.arg == "action" and isinstance(kw.value, ast.Attribute) and kw.value.attr == "BooleanOptionalAction":
                return True
        return False

    for node in ast.walk(tree):
        if isinstance(node, ast.For) and isinstance(node.target, ast.Name):
            if isinstance(node.iter, (ast.Tuple, ast.List)):
                str_elts = {
                    e.value for e in node.iter.elts if isinstance(e, ast.Constant) and isinstance(e.value, str)
                }
                if str_elts:
                    loop_vars.setdefault(node.target.id, set()).update(str_elts)

    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "add_argument":
            bool_opt = _is_bool_opt_call(node)
            for arg in node.args:
                if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                    _add_opt(arg.value, is_bool_optional=bool_opt)
                elif isinstance(arg, ast.Name) and arg.id in loop_vars:
                    for val in loop_vars[arg.id]:
                        _add_opt(val, is_bool_optional=bool_opt)
    return flags


def test_all_eval_bundle_jobs_have_exact_declared_wired_parameter_parity() -> None:
    """All 14 Jobs in `bundles/evals/resources/*.yml` declare exactly the parameters wired into their tasks."""
    jobs = _load_eval_jobs()
    assert len(jobs) >= 14, f"expected at least 14 eval Jobs, found {len(jobs)}"

    failures: list[str] = []
    for jkey, (fname, job) in sorted(jobs.items()):
        dead, missing = _check_job_param_parity(job)
        if dead or missing:
            failures.append(f"{fname}::{jkey}: dead_declared={dead}, missing_declared={missing}")
    assert not failures, "Job parameter parity mismatches:\n" + "\n".join(failures)

    # Explicitly confirm YAML alias `*gate_params` wires baseline_run_ids and change_ref on codex & terminus.
    for jkey in ("cap_harbor_regression", "cap_harbor_codex", "cap_harbor_terminus"):
        _, job = jobs[jkey]
        wired = _collect_wired_job_params(job["tasks"])
        assert {"baseline_run_ids", "change_ref"}.issubset(wired), f"{jkey} missing gate alias params"


def test_all_eval_bundle_python_wheel_task_cli_flags_exist_in_scripts() -> None:
    """Every `--flag` passed to a `python_wheel_task` in `bundles/evals/resources/*.yml` is accepted by its script."""
    jobs = _load_eval_jobs()
    checked_tasks = 0
    failures: list[str] = []

    for jkey, (fname, job) in sorted(jobs.items()):
        for task in job.get("tasks") or []:
            pwt = task.get("python_wheel_task") or {}
            params = pwt.get("parameters") or []
            if not params:
                continue
            checked_tasks += 1
            script_rel = params[0]
            script_path = REPO_ROOT / script_rel
            if not script_path.is_file():
                failures.append(f"{fname}::{jkey}.{task['task_key']}: missing script {script_rel!r}")
                continue
            accepted = _extract_declared_argparse_flags(script_path)
            passed = _extract_cli_flags(params)
            unknown = [flag for flag in passed if flag not in accepted]
            if unknown:
                failures.append(f"{fname}::{jkey}.{task['task_key']} ({script_rel}): unknown flags {unknown}")

    assert checked_tasks >= 30, f"expected at least 30 python_wheel_task entries, checked {checked_tasks}"
    assert not failures, "CLI flag parity mismatches:\n" + "\n".join(failures)


def test_parity_helpers_catch_dead_param_undeclared_param_and_unknown_flag(tmp_path: Path) -> None:
    """Negative tests proving the parity checks catch dead params, undeclared refs, and bogus CLI flags."""
    job_dead = {
        "parameters": [{"name": "suite", "default": ""}, {"name": "orphan_param", "default": ""}],
        "tasks": [{"task_key": "t", "python_wheel_task": {"parameters": ["s.py", "--suite", "{{job.parameters.suite}}"]}}],
    }
    assert _check_job_param_parity(job_dead) == (["orphan_param"], [])

    job_undeclared = {
        "parameters": [{"name": "suite", "default": ""}],
        "tasks": [{"task_key": "t", "python_wheel_task": {"parameters": ["s.py", "--suite", "{{job.parameters.suite}}", "--x={{job.parameters.ghost}}"]}}],
    }
    assert _check_job_param_parity(job_undeclared) == ([], ["ghost"])

    fake_script = tmp_path / "mini_cli.py"
    fake_script.write_text(
        "import argparse\n"
        "def main():\n"
        "    p = argparse.ArgumentParser()\n"
        "    p.add_argument('--known-flag')\n"
        "    return p.parse_args()\n",
        encoding="utf-8",
    )
    accepted = _extract_declared_argparse_flags(fake_script)
    assert accepted == {"--known-flag"}
    passed = _extract_cli_flags(["mini_cli.py", "--known-flag=1", "--typo-flag=2"])
    assert [f for f in passed if f not in accepted] == ["--typo-flag"]
