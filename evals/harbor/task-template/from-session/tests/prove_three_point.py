"""Three-point proof evaluator for from-session Harbor tasks (evals/harbor/skills/task-from-session/SKILL.md).

A session-derived task is only trustworthy when its deterministic verifier separates good work from bad or missing work:
- good (solution/solve.sh): must score reward >= 1.0 with integrity == 1.
- weak (solution/weak.sh, optional): when provided, must score reward < 1.0 with integrity == 1 (must fail the hidden tests, not trip
  integrity or crash; if the weak fixture passes, the hidden tests are too loose).
- nop (unmodified base workspace): must score reward == 0.0 with integrity == 1.

Pure standard library. Runs locally on a task directory (Linux / GNU coreutils for verify.sh) or evaluates recorded reward dicts.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
from collections import Counter
from pathlib import Path
from typing import Any, Mapping

MANIFEST_CMD = (
    r"find . -path ./.git -prune -o -name __pycache__ -prune -o \( -type f -o -type l \) -print0"
    r" | sort -z | xargs -0 -r sha256sum"
)
CD_APP_LINE = re.compile(r"""^([ \t]*)cd[ \t]+(?:"/app"|'/app'|/app)([ \t]*(?:#.*)?)$""", re.MULTILINE)
LITERAL_APP_PATH = re.compile(r"(?<!:-)/app/")


def _has_gnu_coreutils() -> bool:
    stat_out = subprocess.run(["stat", "--version"], capture_output=True, text=True)
    sha_out = subprocess.run(["sha256sum", "--version"], capture_output=True, text=True)
    return stat_out.returncode == 0 and "GNU" in stat_out.stdout and sha_out.returncode == 0


def _kit_root() -> Path | None:
    """A standalone copy in a task has no trusted siblings or kit modules."""
    script = Path(__file__).absolute()
    if script.parts[-4:] != ("task-template", "from-session", "tests", "prove_three_point.py"):
        return None
    if any(p.is_symlink() for p in (script, *script.parents[:4])):
        return None
    return script.parents[3]


def _uses_studio_observation_pair(task_dir: Path) -> bool:
    """Compare both regular files with this evaluator's shipped sibling, never a task-supplied reference."""
    kit = _kit_root()
    if kit is None:
        return False
    trusted = kit / "task-template" / "studio-observation-v1"
    if any(p.is_symlink() for p in (trusted, trusted / "tests", task_dir, task_dir / "tests", *task_dir.parents)):
        return False
    for rel in ("tests/verify.sh", "tests/run_tests.py"):
        actual, reference = task_dir / rel, trusted / rel
        if any(p.is_symlink() or not p.is_file() for p in (actual, reference)):
            return False
        if actual.samefile(reference) or actual.read_bytes() != reference.read_bytes():
            return False
    return True


def _load_task_metrics(task_dir: Path) -> tuple[dict[str, Any] | None, str | None]:
    """Load and validate optional tests/metrics.json against tests/expected_tests.json."""
    metrics_path = task_dir / "tests" / "metrics.json"
    if not metrics_path.exists() and not metrics_path.is_symlink():
        return None, None
    expected_path = task_dir / "tests" / "expected_tests.json"
    if expected_path.is_symlink() or not expected_path.is_file():
        return None, "metrics.json present but expected_tests.json must be a regular file"
    try:
        expected_data = json.loads(expected_path.read_text(encoding="utf-8"))
        expected_tests = expected_data.get("tests") if isinstance(expected_data, dict) else None
    except (OSError, ValueError) as exc:
        return None, f"metrics.json present but expected_tests.json is unreadable: {exc}"
    if not isinstance(expected_tests, list) or not expected_tests or not all(
        isinstance(t, str) and t.strip() for t in expected_tests
    ):
        return None, "metrics.json present but expected_tests.json has no test IDs"

    kit = _kit_root()
    bm_path = kit / "cap_harbor" / "benchmark_metrics.py" if kit else None
    if bm_path and not bm_path.parent.is_symlink() and not bm_path.is_symlink() and bm_path.is_file():
        import importlib.util

        spec = importlib.util.spec_from_file_location("_cap_benchmark_metrics", bm_path)
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            try:
                # Keep the v2 envelope for the same eligibility checks as uploaded proofs.
                return mod.validate_metrics_file(metrics_path, expected_tests), None
            except (OSError, ValueError) as exc:
                return None, f"invalid tests/metrics.json: {exc}"

    if metrics_path.is_symlink() or not metrics_path.is_file():
        return None, "tests/metrics.json must be a regular file"
    try:
        doc = json.loads(metrics_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return None, f"invalid tests/metrics.json: {exc}"
    if not isinstance(doc, dict) or not (1 <= len(doc) <= 10):
        return None, "tests/metrics.json must be a JSON object with 1..10 metrics"
    expected_set = set(expected_tests)
    name_re = re.compile(r"^[a-z0-9][a-z0-9_]{0,63}$")
    forbidden_cats = frozenset({"Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp"})
    for name, entry in doc.items():
        if not isinstance(name, str) or not name_re.fullmatch(name):
            return None, f"invalid metric name {name!r}"
        if not isinstance(entry, dict) or set(entry.keys()) != {"description", "tests"}:
            return None, f"metric {name!r} must have exact keys 'description' and 'tests'"
        desc = entry.get("description")
        if (
            not isinstance(desc, str)
            or any(unicodedata.category(ch) in forbidden_cats for ch in desc)
            or not desc.strip()
            or len(desc.strip()) > 200
        ):
            return None, f"metric {name!r} has invalid description"
        tests = entry.get("tests")
        if (
            not isinstance(tests, list)
            or not tests
            or any(
                not isinstance(t, str) or not t.strip() or any(unicodedata.category(ch) in forbidden_cats for ch in t)
                for t in tests
            )
            or len(set(tests)) != len(tests)
            or any(t not in expected_set for t in tests)
        ):
            return None, f"metric {name!r} has invalid or unknown tests"
    return doc, None


def evaluate_three_point(
    good: Mapping[str, object] | None,
    nop: Mapping[str, object] | None,
    weak: Mapping[str, object] | None = None,
    *,
    require_weak: bool = False,
    script_errors: Mapping[str, str] | None = None,
    metrics: Mapping[str, Any] | None = None,
    allow_missing_observations: bool = False,
) -> tuple[bool, list[str]]:
    """Evaluate validated metrics. Only a byte-verified Studio pair may opt in to control markers."""
    errors: list[str] = []
    script_errors = script_errors or {}

    def _num(payload: Mapping[str, object] | None, key: str) -> float | None:
        if not isinstance(payload, Mapping):
            return None
        val = payload.get(key)
        if isinstance(val, bool) or not isinstance(val, (int, float)):
            return None
        try:
            fval = float(val)
        except OverflowError:
            return None
        return fval if math.isfinite(fval) else None

    if "good" in script_errors:
        errors.append(f"good: {script_errors['good']}")
    else:
        good_reward = _num(good, "reward")
        good_integrity = _num(good, "integrity")
        if good_reward is None:
            errors.append("good: verifier produced no finite numeric reward (expected reward == 1)")
        elif good_reward < 1.0:
            errors.append(f"good: scored {good_reward:g}, expected 1 (reference solution must pass every hidden test)")
        if good_integrity is None:
            errors.append("good: verifier produced no finite integrity score (expected integrity == 1)")
        elif good_integrity < 1.0:
            errors.append(f"good: integrity is {good_integrity:g}, expected 1 (reference solution modified protected test setup)")

    if "weak" in script_errors:
        errors.append(f"weak: {script_errors['weak']}")
    elif require_weak and weak is None:
        errors.append("weak: solution/weak.sh was expected but produced no reward")
    elif weak is not None:
        weak_reward = _num(weak, "reward")
        weak_integrity = _num(weak, "integrity")
        if weak_reward is None:
            errors.append("weak: verifier produced no finite numeric reward (expected reward < 1)")
        elif weak_reward >= 1.0:
            errors.append(
                f"weak: scored {weak_reward:g}, expected < 1 (weak fixture passed; tighten the hidden tests so they catch this failure mode)"
            )
        if weak_integrity is None:
            errors.append("weak: verifier produced no finite integrity score (expected integrity == 1)")
        elif weak_integrity < 1.0:
            errors.append(
                f"weak: integrity is {weak_integrity:g}, expected 1 (weak fixture modified protected test setup instead of failing hidden tests)"
            )

    if "nop" in script_errors:
        errors.append(f"nop: {script_errors['nop']}")
    nop_reward = _num(nop, "reward")
    nop_integrity = _num(nop, "integrity")
    if nop_reward is None:
        errors.append("nop: verifier produced no finite numeric reward (expected reward == 0)")
    elif nop_reward != 0.0:
        errors.append(f"nop: scored {nop_reward:g}, expected 0 (unmodified base workspace must fail the hidden tests)")
    if nop_integrity is None:
        errors.append("nop: verifier produced no finite integrity score (expected integrity == 1)")
    elif nop_integrity < 1.0:
        errors.append(f"nop: integrity is {nop_integrity:g}, expected 1 (unmodified base workspace tripped integrity before tests ran)")

    metrics = metrics or {}
    is_v2 = (
        isinstance(metrics.get("schema_version"), int)
        and metrics.get("schema_version") == 2
        and isinstance(metrics.get("metrics"), Mapping)
    )
    norm_metrics = metrics["metrics"] if is_v2 else metrics
    eligible: set[str] = set()
    gating: list[str] = []
    if allow_missing_observations:
        if not is_v2 or not all(
            isinstance(spec, Mapping) and spec.get("source", "tests") == "tests"
            and isinstance(spec.get("tests"), list) and spec["tests"]
            and all(isinstance(t, str) and t.strip() for t in spec["tests"])
            for spec in norm_metrics.values()
        ):
            return False, [*errors, "Studio observations require v2 test-backed metrics"]
        gating = [name for name, spec in norm_metrics.items() if spec.get("kind") == "gating"]
        if not gating:
            return False, [*errors, "Studio observations require at least one gating metric"]
        uses = Counter(t for spec in norm_metrics.values() for t in spec["tests"])
        eligible = {
            name for name, spec in norm_metrics.items()
            if spec.get("kind") == "side" and all(uses[t] == 1 for t in spec["tests"])
        }

    # A marker replaces a score. Never infer it from a missing, null or malformed score.
    absent: dict[str, set[str]] = {"nop": set(), "weak": set()}
    for case, row in (("good", good), ("nop", nop), ("weak", weak)):
        if not isinstance(row, Mapping):
            continue
        if "studio_incomplete" in row:
            errors.append(f"{case}: studio_incomplete marker invalidates the proof")
        if allow_missing_observations:
            if _num(row, "reward") != (1 if case == "good" else 0) or _num(row, "integrity") != 1:
                errors.append(f"{case}: Studio proof requires the expected binary reward and integrity == 1")
            # Only the trusted pair reports this count, after every required test ran.
            # A low metric score can also reflect a loader error, skip or missing test.
            failures = _num(row, "required_failures")
            if failures is None or not failures.is_integer() or failures < 0:
                errors.append(f"{case}: missing or invalid required_failures count, expected complete required checks")
            elif case == "good" and failures != 0:
                errors.append("good: expected zero required assertion failures")
            elif case != "good" and failures == 0:
                errors.append(f"{case}: expected at least one required assertion failure")
        elif "required_failures" in row:
            errors.append(f"{case}: required_failures requires the trusted Studio verifier pair")
        for key in row:
            if not isinstance(key, str):
                errors.append(f"{case}: reward keys must be strings")
                continue
            prefix, _, name = key.partition(".")
            if prefix != "missing_observation":
                continue
            if case == "good" or name not in eligible or f"metric.{name}" in row or _num(row, key) != 1.0:
                errors.append(f"{case}: invalid or conflicting {key} marker")
            else:
                absent[case].add(name)
        if allow_missing_observations and case != "good" and not any(
            (score := _num(row, f"metric.{name}")) is not None and score < 1.0 for name in gating
        ):
            errors.append(f"{case}: expected a failed gating check")

    if norm_metrics:
        has_weak = weak is not None and "weak" not in script_errors
        has_good = "good" not in script_errors
        non_side_checked = 0
        non_side_separated = 0
        any_checked = 0
        any_separated = 0
        for m_name, spec in norm_metrics.items():
            m_key = f"metric.{m_name}"
            rng = spec.get("range") if isinstance(spec, Mapping) else None
            lo, hi = (float(rng[0]), float(rng[1])) if isinstance(rng, list) and len(rng) == 2 else (0.0, 1.0)
            source = spec.get("source") if isinstance(spec, Mapping) else None
            is_collector = source == "collector" or (isinstance(spec, Mapping) and "tests" not in spec)
            kind = (spec.get("kind") if isinstance(spec, Mapping) else None) or "gating"
            direction = (spec.get("direction") if isinstance(spec, Mapping) else None) or "higher_is_better"
            lower_better = direction == "lower_is_better"

            g_val = _num(good, m_key) if has_good else None
            g_ok = False
            if has_good:
                if is_collector:
                    if g_val is None or not (lo <= g_val <= hi):
                        errors.append(f"good: {m_key} is {g_val!r}, expected finite score in [{lo:g}, {hi:g}]")
                    else:
                        g_ok = True
                elif g_val is None or g_val != 1.0:
                    errors.append(f"good: {m_key} is {g_val!r}, expected 1.0")
                else:
                    g_ok = True

            n_val = _num(nop, m_key)
            n_ok = n_val is not None and (lo <= n_val <= hi)
            if not n_ok and m_name not in absent["nop"]:
                errors.append(f"nop: {m_key} is {n_val!r}, expected finite score in [{lo:g}, {hi:g}]")
            elif g_ok and g_val is not None and n_val is not None:
                inverted_nop = (g_val > n_val) if lower_better else (g_val < n_val)
                if inverted_nop:
                    op = "<" if lower_better else ">"
                    errors.append(
                        f"nop: {m_key} is inverted for direction '{direction}' "
                        f"(good={g_val:g}, nop={n_val:g}; expected good {op} nop)"
                    )
                elif kind == "continuous" and g_val == n_val:
                    op = "<" if lower_better else ">"
                    errors.append(
                        f"nop: continuous {m_key} did not separate good from nop "
                        f"(good={g_val:g}, nop={n_val:g}; expected good {op} nop for '{direction}')"
                    )

            if has_weak:
                w_val = _num(weak, m_key)
                w_ok = w_val is not None and (lo <= w_val <= hi)
                if not w_ok and m_name not in absent["weak"]:
                    errors.append(f"weak: {m_key} is {w_val!r}, expected finite score in [{lo:g}, {hi:g}]")
                elif g_ok and g_val is not None and w_val is not None:
                    any_checked += 1
                    if kind != "side":
                        non_side_checked += 1
                    good_beats_weak = (g_val < w_val) if lower_better else (g_val > w_val)
                    inverted_weak = (g_val > w_val) if lower_better else (g_val < w_val)
                    if good_beats_weak:
                        any_separated += 1
                        if kind != "side":
                            non_side_separated += 1
                    elif inverted_weak:
                        op = "<" if lower_better else ">"
                        errors.append(
                            f"weak: {m_key} is inverted for direction '{direction}' "
                            f"(good={g_val:g}, weak={w_val:g}; expected good {op} weak; check declared direction)"
                        )
                    elif kind == "continuous":
                        op = "<" if lower_better else ">"
                        errors.append(
                            f"weak: continuous {m_key} did not separate good from weak "
                            f"(good={g_val:g}, weak={w_val:g}; expected good {op} weak for '{direction}')"
                        )

        if has_weak and has_good:
            if non_side_checked > 0 and non_side_separated == 0:
                errors.append("weak: no declared non-side metric separated good from weak in its declared direction")
            elif non_side_checked == 0 and any_checked > 0 and any_separated == 0:
                errors.append("weak: no declared metric separated good from weak in its declared direction")

    return not errors, errors


def _rewrite_solution_script(text: str, app: Path) -> tuple[str, str | None]:
    """Rewrite standalone `cd /app` lines to the temp workspace and reject raw `/app/...` paths."""
    rewritten = CD_APP_LINE.sub(rf'\1cd "{app}"\2', text)
    if LITERAL_APP_PATH.search(rewritten):
        return rewritten, (
            'script references literal "/app/..."; use `cd "${CAP_APP:-/app}"` and relative paths so local 3-point proofs '
            "do not touch host /app"
        )
    return rewritten, None


def _run_case(
    task_dir: Path,
    base_dir: Path,
    case_dir: Path,
    solution_script: Path | None,
    *,
    python_dir: str | None = None,
) -> tuple[str, dict | None, str | None, list[str]]:
    """Run one case (good, weak, or nop). Returns (combined_output, reward_dict, script_error, passed_test_ids)."""
    app = case_dir / "app"
    base_copy = case_dir / "cap-base"
    logs = case_dir / "logs"
    shutil.copytree(base_dir, app)
    gitkeep = app / ".gitkeep"
    if gitkeep.is_file():
        gitkeep.unlink()

    env_path = f"{python_dir or Path(sys.executable).parent}:/usr/local/bin:/usr/bin:/bin"
    base_env = {"PATH": env_path, "HOME": str(case_dir)}

    manifest = subprocess.run(MANIFEST_CMD, shell=True, cwd=app, env=base_env, capture_output=True, text=True, check=True).stdout
    (case_dir / "cap-base.sha256").write_text(manifest)
    shutil.copytree(app, base_copy)
    logs.mkdir()

    # Initialize a clean single-commit git repo in app (matching environment/Dockerfile) so `git apply` works identically.
    git_cmds = [
        ["git", "init", "-q"],
        ["git", "add", "-A"],
        [
            "git",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "user.name=base",
            "-c",
            "user.email=base@example.invalid",
            "commit",
            "--allow-empty",
            "-qm",
            "base",
        ],
    ]
    for cmd in git_cmds:
        subprocess.run(cmd, cwd=app, env=base_env, capture_output=True, text=True, check=True)

    if solution_script is not None:
        rewritten, path_err = _rewrite_solution_script(solution_script.read_text(), app)
        if path_err is not None:
            return "", None, f"solution/{solution_script.name}: {path_err}", []
        run_script = case_dir / solution_script.name
        run_script.write_text(rewritten)
        sol_env = {**base_env, "CAP_APP": str(app)}
        sol = subprocess.run(["bash", str(run_script)], cwd=app, env=sol_env, capture_output=True, text=True)
        if sol.returncode != 0:
            return sol.stdout + sol.stderr, None, f"solution/{solution_script.name} exited with code {sol.returncode}", []

    env = {
        **base_env,
        "CAP_APP": str(app),
        "CAP_BASE": str(base_copy),
        "CAP_HIDDEN": str(task_dir / "tests" / "hidden"),
        "CAP_LOGS": str(logs),
        "CAP_EXPECTED": str(task_dir / "tests" / "expected_tests.json"),
        "CAP_METRICS": str(task_dir / "tests" / "metrics.json"),
    }
    proc = subprocess.run(["bash", str(task_dir / "tests" / "test.sh")], env=env, capture_output=True, text=True)
    reward_path = logs / "reward.json"
    reward = json.loads(reward_path.read_text()) if reward_path.is_file() else None
    passed_ids: list[str] = []
    results_path = logs / "test-results.json"
    if results_path.is_file():
        try:
            outcomes = json.loads(results_path.read_text()).get("outcomes", {})
            if isinstance(outcomes, dict):
                passed_ids = sorted(tid for tid, outcome in outcomes.items() if outcome == "passed")
        except ValueError:
            passed_ids = []
    return proc.stdout + proc.stderr, reward, None, passed_ids


def _template_warnings(task_dir: Path) -> list[str]:
    warnings: list[str] = []
    toml = task_dir / "task.toml"
    if toml.is_file():
        text = toml.read_text()
        if "example-org/session-task-example" in text:
            warnings.append("task.toml still uses the template name 'example-org/session-task-example'")
        if "replace-with-" in text:
            warnings.append("task.toml still contains 'replace-with-' placeholder metadata")
    test_sh = task_dir / "tests" / "test.sh"
    if test_sh.is_file() and 'CAP_TESTS="tests.test_example"' in test_sh.read_text():
        warnings.append("tests/test.sh still points CAP_TESTS at 'tests.test_example'")
    kit = _kit_root()
    solv_path = kit / "cap_harbor" / "solvability.py" if kit else None
    if solv_path and not solv_path.parent.is_symlink() and not solv_path.is_symlink() and solv_path.is_file():
        import importlib.util

        spec = importlib.util.spec_from_file_location("_cap_solvability", solv_path)
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            warnings.extend(mod.check_task(task_dir))
    return warnings


def prove_task(task_dir: Path, *, python_dir: str | None = None) -> dict:
    """Run the 3-point proof (good, optional weak, nop) locally against task_dir/environment/base."""
    if not _has_gnu_coreutils():
        raise RuntimeError(
            "prove_three_point.py requires GNU coreutils (stat -c, sha256sum --quiet), matching the Databricks Sandbox. "
            'Run on Linux or inside Docker, e.g.: docker run --rm -v "$PWD:/work" -w /work ubuntu:24.04 '
            "bash -lc 'apt-get -qq update && apt-get -qq install -y git python3 >/dev/null && python3 "
            "evals/harbor/task-template/from-session/tests/prove_three_point.py <task-dir>'"
        )
    # Keep the original path for identity checks. Resolving it first can hide a symlink.
    original = task_dir.absolute()
    studio_pair = _uses_studio_observation_pair(original)
    task_dir = task_dir.resolve()
    base_dir = task_dir / "environment" / "base"
    if not base_dir.is_dir():
        raise FileNotFoundError(f"{base_dir} not found: place the starting workspace snapshot under environment/base/")
    solve = task_dir / "solution" / "solve.sh"
    if not solve.is_file():
        raise FileNotFoundError(f"{solve} not found")
    weak_script = task_dir / "solution" / "weak.sh"
    has_weak = weak_script.is_file()

    script_errors: dict[str, str] = {}
    with tempfile.TemporaryDirectory(prefix="cap-3pt-") as tmp:
        root = Path(tmp)
        good_out, good_reward, good_err, good_passed = _run_case(
            task_dir, base_dir, root / "good", solve, python_dir=python_dir
        )
        if good_err:
            script_errors["good"] = good_err
        if has_weak:
            weak_out, weak_reward, weak_err, _ = _run_case(
                task_dir, base_dir, root / "weak", weak_script, python_dir=python_dir
            )
            if weak_err:
                script_errors["weak"] = weak_err
        else:
            weak_out, weak_reward = None, None
        nop_out, nop_reward, nop_err, _ = _run_case(task_dir, base_dir, root / "nop", None, python_dir=python_dir)
        if nop_err:
            script_errors["nop"] = nop_err

    metrics_doc, metrics_err = _load_task_metrics(task_dir)
    ok, errors = evaluate_three_point(
        good_reward, nop_reward, weak_reward, require_weak=has_weak, script_errors=script_errors,
        metrics=metrics_doc, allow_missing_observations=studio_pair,
    )
    if metrics_err is not None:
        errors = [metrics_err, *errors]
        ok = False
    if studio_pair != _uses_studio_observation_pair(original):
        errors.append("Studio verifier pair changed during proof")
        ok = False
    metric_scores: dict[str, dict[str, object]] = {}
    if metrics_doc:
        entries = metrics_doc["metrics"] if metrics_doc.get("schema_version") == 2 else metrics_doc
        for m_name, m_entry in entries.items():
            m_key = f"metric.{m_name}"
            metric_scores[m_name] = {
                "description": m_entry.get("description", ""),
                "tests": list(m_entry.get("tests", [])),
            }
            for case, row in (("good", good_reward), ("weak", weak_reward), ("nop", nop_reward)):
                if studio_pair and isinstance(row, Mapping) and f"missing_observation.{m_name}" in row and m_key not in row:
                    continue
                metric_scores[m_name][case] = row.get(m_key) if isinstance(row, Mapping) else None
    return {
        "passed": ok,
        "errors": errors,
        "warnings": _template_warnings(task_dir),
        "good": good_reward,
        "weak": weak_reward,
        "nop": nop_reward,
        "has_weak": has_weak,
        "metrics": metric_scores,
        "good_passed_tests": good_passed,
        "outputs": {"good": good_out, "weak": weak_out, "nop": nop_out},
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Run the 3-point proof (good=1, weak<1, nop=0) on a from-session task directory.")
    p.add_argument("task_dir", nargs="?", default=str(Path(__file__).resolve().parents[1]), help="Path to the Harbor task directory")
    p.add_argument("--verbose", action="store_true", help="Print verifier stdout/stderr for every case, even when passing")
    p.add_argument(
        "--record-expected",
        action="store_true",
        help="Write tests/expected_tests.json from the good solution's passed test IDs before checking the 3-point proof",
    )
    args = p.parse_args()
    task_dir = Path(args.task_dir)
    try:
        result = prove_task(task_dir)
    except (FileNotFoundError, RuntimeError) as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(2)

    if args.record_expected and result["good_passed_tests"]:
        expected_path = task_dir / "tests" / "expected_tests.json"
        if any(p.is_symlink() for p in (expected_path, *expected_path.parents)):
            p.error("cannot record expected tests through a symlink")
        expected_path.write_text(json.dumps({"tests": result["good_passed_tests"]}, indent=2) + "\n")
        print(f"wrote {len(result['good_passed_tests'])} test IDs to {expected_path}", file=sys.stderr)
        result = prove_task(task_dir)

    summary = {k: result[k] for k in ("passed", "good", "weak", "nop", "has_weak", "errors", "warnings")}
    print(json.dumps(summary, indent=2))
    for warn in result["warnings"]:
        print(f"WARN: {warn}", file=sys.stderr)
    if args.verbose or not result["passed"]:
        for name in ("good", "weak", "nop"):
            out = result["outputs"].get(name)
            if out and (args.verbose or any(e.startswith(f"{name}:") for e in result["errors"])):
                print(f"\n--- {name} output ---\n{out.rstrip()}", file=sys.stderr)
        if not result["passed"] and result["good_passed_tests"] and not (task_dir / "tests" / "expected_tests.json").is_file():
            print(
                f"\nHint: good passed {len(result['good_passed_tests'])} test(s); re-run with --record-expected to write tests/expected_tests.json.",
                file=sys.stderr,
            )
    if not result["passed"]:
        for err in result["errors"]:
            print(f"FAIL: {err}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
