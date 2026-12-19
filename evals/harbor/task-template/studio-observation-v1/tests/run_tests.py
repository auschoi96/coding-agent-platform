"""The from-pr / from-session verifier's test runner (`tests/run_tests.py`), run by `tests/verify.sh` as
`python3 -I run_tests.py <runner> <app> <out.json> <targets...>`.

It records each test's outcome itself, so a pass doesn't rest on the exit code: code under test that exits early (`os._exit(0)` at import)
leaves no results file, and `verify.sh` then scores 0. The grader comes from the image and the code under test from the repository:
- `-I` keeps the working directory, PYTHONPATH and the user site off `sys.path`.
- The runner (`unittest` or `pytest`) is imported before the task's import roots are on `sys.path`, so it and what it loads when imported
  come from the image: an `/app/pytest.py`, `/app/_pytest/` or `/app/pluggy.py` is inert.
- Before the task's import roots are placed ahead of site-packages, any third-party site-packages module imported by the hidden tests
  (or listed in `CAP_PROTECTED_MODULES`) that did not exist in `CAP_BASE` is recorded; if adding the import roots causes that module to
  resolve inside `/app`, it is recorded as foreign and scored integrity 0.
- When `tests/oracle_eval.py` exists beside `run_tests.py`, A1b runs a hardened split-phase oracle:
  - Refuses `CAP_EVAL_SEED` unless `CAP_EVAL_REPLAY=1` (and refuses unconditionally when `CAP_GATED_RUN=1`).
  - Hardens parent with `PR_SET_DUMPABLE=0` before reading `oracle_eval.py` into memory and unlinking it off disk.
  - Passes the CSPRNG/replay seed strictly via `--seed-stdin` (never argv or env).
  - Locks `oracle_priv` and `$logs` (`/logs/verifier`) to `0700` root (failing closed on `chmod` error).
  - Tier 1 (`CAP_ORACLE_TIER=1`, default, provenance `"oracle-recomputed"`): drops test-runner child to `65534:65534` with
    `PR_CAPBSET_DROP(19)` + `PR_SET_NO_NEW_PRIVS=1` (`CapEff=CapPrm=CapAmb=0`), sweeps `/proc` survivors in a bounded 10-pass loop
    (failing closed if pass 1 saw any post-spawn survivor), copies child outputs only after 0 survivors, then invokes `oracle_eval.py grade`.
  - Tier 2 (`CAP_ORACLE_TIER=2`, provenance `"parent-process"`): keeps untainted measuring child at `uid=0` (`PR_SET_DUMPABLE=0`),
    enforces zero `/app` modules in `sys.modules` (failing closed with `tier2_tainted`), relies on `process_boundary.IsolatedGraderSession`
    for `65534` agent grandchildren, sweeps `/proc` survivors in parent too, then invokes `oracle_eval.py grade`.
  - Logs `verify: seed=<hex> source=<csprng|replay>` strictly AFTER grading completes.
"""

from __future__ import annotations

import ast
import importlib
import importlib.util
import json
import math
import os
import re
import secrets
import shutil
import signal
import site
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

_SEED_HEX_RE = re.compile(r"^[0-9a-fA-F]{8,64}$")


def with_roots(path: list[str], roots: list[str], site_dirs_set: set[str]) -> list[str]:
    """`path` with `roots` inserted before its first site-packages entry: after the standard library, ahead of installed packages."""
    first = next((i for i, p in enumerate(path) if p and os.path.normpath(p) in site_dirs_set), len(path))
    return path[:first] + roots + path[first:]


def site_dirs() -> set[str]:
    return {os.path.normpath(p) for p in site.getsitepackages()}


def from_app(name: str, app: str, roots: list[str] | None = None) -> str | None:
    """Where `import name` would load from, if that is inside the app; None if it resolves elsewhere or not at all."""
    app_real = os.path.realpath(app)
    if roots:
        for rdir in roots:
            if not os.path.isdir(rdir):
                continue
            for cand in (
                os.path.join(rdir, f"{name}.py"),
                os.path.join(rdir, name, "__init__.py"),
                os.path.join(rdir, name),
                os.path.join(rdir, f"{name}.so"),
            ):
                if os.path.exists(cand) or os.path.islink(cand):
                    if os.path.realpath(cand).startswith(app_real + os.sep) or os.path.islink(cand):
                        return cand
            try:
                for entry in os.listdir(rdir):
                    if entry.startswith(f"{name}.") and entry.endswith(".so"):
                        return os.path.join(rdir, entry)
            except OSError:
                pass
    try:
        spec = importlib.util.find_spec(name)
    except (ImportError, ValueError):
        return None
    origin = spec.origin if spec else None
    if origin and os.path.realpath(origin).startswith(app_real + os.sep):
        return origin
    if spec and spec.submodule_search_locations:
        for loc in spec.submodule_search_locations:
            if os.path.realpath(loc).startswith(app_real + os.sep):
                return loc
    return None


def _exists_in_base(name: str, base_dir: str, root_rels: list[str]) -> bool:
    if not base_dir or not os.path.isdir(base_dir):
        return False
    for rel in root_rels:
        rdir = os.path.normpath(os.path.join(base_dir, rel))
        if os.path.isfile(os.path.join(rdir, f"{name}.py")) or os.path.isdir(os.path.join(rdir, name)):
            return True
    return False


def _hidden_imports(hidden_dir: str) -> set[str]:
    found: set[str] = set()
    if not hidden_dir or not os.path.isdir(hidden_dir):
        return found
    for dirpath, _, filenames in os.walk(hidden_dir):
        for fname in filenames:
            if not fname.endswith(".py"):
                continue
            fpath = os.path.join(dirpath, fname)
            try:
                with open(fpath, encoding="utf-8") as fh:
                    tree = ast.parse(fh.read(), filename=fpath)
            except (OSError, SyntaxError, UnicodeDecodeError):
                continue
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        top = alias.name.split(".", 1)[0]
                        if top:
                            found.add(top)
                elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                    top = node.module.split(".", 1)[0]
                    if top:
                        found.add(top)
    return found


def _protected_third_party(app: str, root_rels: list[str]) -> list[str]:
    """Identify installed third-party modules imported by hidden tests (plus CAP_PROTECTED_MODULES) BEFORE roots enter sys.path."""
    explicit = [m.strip() for m in os.environ.get("CAP_PROTECTED_MODULES", "").split() if m.strip()]
    hidden_dir = os.environ.get("CAP_HIDDEN") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "hidden")
    base_dir = os.environ.get("CAP_BASE") or "/opt/cap-base"
    stdlib = getattr(sys, "stdlib_module_names", frozenset())
    candidates = set(explicit) | (_hidden_imports(hidden_dir) - stdlib)
    protected: list[str] = []
    for mod in sorted(candidates):
        if mod in explicit:
            protected.append(mod)
            continue
        if _exists_in_base(mod, base_dir, root_rels):
            continue
        try:
            spec = importlib.util.find_spec(mod)
        except (ImportError, ValueError):
            spec = None
        if spec is None:
            continue
        origin = spec.origin or ""
        if origin and os.path.realpath(origin).startswith(os.path.realpath(app) + os.sep):
            continue
        protected.append(mod)
    return protected


def run_unittest(targets: list[str], outcomes: dict[str, str]) -> None:
    import types
    import unittest

    class MissingObservation(Exception):
        """The grader could not observe a report-only measurement."""

    class Recorder(unittest.TextTestResult):
        # A subtest, the test body and cleanup can all report the same test ID.
        # An assertion beats an absent observation. An incomplete check can
        # never serve as evidence of a correctly rejected negative control.
        priority = {"passed": 0, "missing_observation": 1, "failed": 2, "skipped": 3, "xfailed": 3, "xpassed": 3, "error": 4}

        def _record(self, test, outcome, err=None):
            if err is not None and err[0] is MissingObservation:
                outcome = "missing_observation"
            test_id = test.id()
            prior = outcomes.get(test_id)
            if prior is None or self.priority[outcome] > self.priority[prior]:
                outcomes[test_id] = outcome

        def addSuccess(self, test):
            super().addSuccess(test)
            self._record(test, "passed")

        def addFailure(self, test, err):
            super().addFailure(test, err)
            self._record(test, "failed" if issubclass(err[0], AssertionError) else "error", err)

        def addError(self, test, err):
            super().addError(test, err)
            self._record(test, "error", err)

        def addSkip(self, test, reason):
            super().addSkip(test, reason)
            self._record(test, "skipped")

        def addExpectedFailure(self, test, err):
            super().addExpectedFailure(test, err)
            self._record(test, "xfailed")

        def addUnexpectedSuccess(self, test):
            super().addUnexpectedSuccess(test)
            self._record(test, "xpassed")

        def addSubTest(self, test, subtest, err):
            super().addSubTest(test, subtest, err)
            if err is not None:
                self._record(test, "failed" if issubclass(err[0], AssertionError) else "error", err)

    # Provide the marker directly, without resolving a module on the app's import path.
    module = types.ModuleType("cap_observation")
    module.MissingObservation = MissingObservation
    absent = object()
    previous = sys.modules.get(module.__name__, absent)
    sys.modules["cap_observation"] = module
    try:
        suite = unittest.defaultTestLoader.loadTestsFromNames(targets)
        unittest.TextTestRunner(resultclass=Recorder, stream=sys.stdout, verbosity=1).run(suite)
    finally:
        if previous is absent:
            sys.modules.pop("cap_observation", None)
        else:
            sys.modules["cap_observation"] = previous


def run_pytest(targets: list[str], outcomes: dict[str, str]) -> None:
    import pytest

    class Recorder:
        @pytest.hookimpl(hookwrapper=True, tryfirst=True)
        def pytest_runtest_makereport(self, item, call):
            # A failed call-phase report also covers exceptions in the
            # grader. Only the original exception identifies an assertion.
            report = (yield).get_result()
            if report.when == "call" or report.outcome != "passed":
                if report.outcome == "passed":
                    outcome = "xpassed" if hasattr(report, "wasxfail") else "passed"
                elif report.outcome == "skipped":
                    outcome = "xfailed" if hasattr(report, "wasxfail") else "skipped"
                else:
                    assertion = report.when == "call" and call.excinfo and call.excinfo.errisinstance(AssertionError)
                    outcome = "failed" if assertion else "error"
                if outcomes.get(report.nodeid) in (None, "passed") or outcome == "error":
                    outcomes[report.nodeid] = outcome

        def pytest_collectreport(self, report):
            if report.failed:
                outcomes[report.nodeid or "<collection>"] = "error"

    pytest.main([*targets, "--import-mode=importlib", "-p", "no:cacheprovider", "-q"], plugins=[Recorder()])


def _resolve_oracle_seed() -> tuple[str, str]:
    """Resolve CSPRNG seed or validated replay seed. Refuses `CAP_EVAL_SEED` unless `CAP_EVAL_REPLAY=1`
    and refuses unconditionally when `CAP_GATED_RUN=1`."""
    raw_seed = os.environ.get("CAP_EVAL_SEED", "").strip()
    if raw_seed:
        if os.environ.get("CAP_GATED_RUN", "").strip() == "1":
            sys.exit("run_tests.py: CAP_EVAL_SEED is refused when CAP_GATED_RUN=1")
        if os.environ.get("CAP_EVAL_REPLAY", "").strip() != "1":
            sys.exit("run_tests.py: CAP_EVAL_SEED is refused unless CAP_EVAL_REPLAY=1 is explicitly set")
        if not _SEED_HEX_RE.fullmatch(raw_seed):
            sys.exit(f"run_tests.py: invalid CAP_EVAL_SEED {raw_seed!r}: expected 8..64 hex chars")
        return raw_seed.lower(), "replay"
    return secrets.token_hex(16), "csprng"


def _load_process_boundary(here: Path):
    pb_path = here / "process_boundary.py"
    if pb_path.is_symlink() or not pb_path.is_file():
        sys.exit(f"run_tests.py: split-phase oracle requires {pb_path}")
    spec = importlib.util.spec_from_file_location("process_boundary", pb_path)
    if spec is None or spec.loader is None:
        sys.exit(f"run_tests.py: failed to load {pb_path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["process_boundary"] = mod
    spec.loader.exec_module(mod)
    return mod


def _run_suite_in_process(
    runner: str,
    app: str,
    out: str,
    targets: list[str],
    *,
    tier2_check: bool = False,
    here: Path | None = None,
) -> None:
    pb = None
    if tier2_check and here is not None:
        pb = _load_process_boundary(here)
        pb.harden_parent_dumpable()
    app = os.path.abspath(app)
    root_rels = os.environ.get("CAP_IMPORT_ROOTS", ".").split()
    roots = [os.path.normpath(os.path.join(app, r)) for r in root_rels]
    runners = {"unittest": run_unittest, "pytest": run_pytest}
    if runner not in runners:
        sys.exit(f"run_tests.py has no runner '{runner}'")
    try:
        importlib.import_module(runner)
        failed = None
    except ImportError as e:
        failed = e
    protected = _protected_third_party(app, root_rels)
    sys.path[:] = with_roots(sys.path, roots, site_dirs())
    os.chdir(app)
    outcomes: dict[str, str] = {}
    foreign = [runner] if failed and from_app(runner, app, roots) else []
    for mod in protected:
        if mod not in foreign and from_app(mod, app, roots):
            foreign.append(mod)
    if failed and not foreign:
        sys.exit(f"run_tests.py: the image's {runner} doesn't import ({failed}), so no test ran")
    if not foreign:
        runners[runner](targets, outcomes)
    if tier2_check and pb is not None:
        hidden_dir_raw = os.environ.get("CAP_HIDDEN", "")
        hidden_dir = Path(hidden_dir_raw) if hidden_dir_raw else None
        try:
            pb.assert_no_app_modules_loaded(Path(app), allowed_hidden_dir=hidden_dir)
        except RuntimeError as exc:
            foreign.append(f"tier2_tainted:{exc}")
            outcomes = {}
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"outcomes": outcomes, "foreign": foreign}, f, indent=1, sort_keys=True)


def _run_oracle_phase(
    oracle_src: str,
    oracle_priv: Path,
    phase_args: list[str],
    seed: str,
) -> subprocess.CompletedProcess[str]:
    """Execute `oracle_src` from a transient `0600` file inside `0700` `oracle_priv` (deleted immediately after),
    passing `seed` strictly via `--seed-stdin` (never argv or env)."""
    run_script = oracle_priv / ".oracle_phase.py"
    fd = os.open(str(run_script), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(oracle_src)
        os.chmod(run_script, 0o600)
        clean_env = {
            k: v
            for k, v in os.environ.items()
            if not k.startswith("CAP_EVAL_") and not k.startswith("CAP_ORACLE_")
        }
        return subprocess.run(
            [sys.executable, "-I", str(run_script), *phase_args, "--seed-stdin"],
            input=f"{seed}\n",
            env=clean_env,
            capture_output=True,
            text=True,
        )
    finally:
        try:
            run_script.unlink()
        except OSError:
            pass


def _run_split_phase_oracle(
    runner: str,
    app: str,
    out: str,
    targets: list[str],
    *,
    here: Path,
    oracle_path: Path,
) -> None:
    seed, seed_source = _resolve_oracle_seed()
    tier = (os.environ.get("CAP_ORACLE_TIER", "1") or "1").strip()
    if tier not in ("1", "2"):
        sys.exit(f"run_tests.py: invalid CAP_ORACLE_TIER {tier!r}: expected '1' or '2'")
    provenance = "parent-process" if tier == "2" else "oracle-recomputed"

    pb = _load_process_boundary(here)
    pb.harden_parent_dumpable()

    if oracle_path.is_symlink() or not oracle_path.is_file():
        sys.exit(f"run_tests.py: oracle_eval.py must be a regular file: {oracle_path}")
    oracle_src = oracle_path.read_text(encoding="utf-8")
    os.unlink(oracle_path)
    if oracle_path.exists() or oracle_path.is_symlink():
        sys.exit(f"run_tests.py: FAIL-CLOSED: failed to remove oracle off disk: {oracle_path}")
    print("verify: oracle off disk during run_suite", flush=True)

    is_linux = sys.platform.startswith("linux")
    is_root = is_linux and os.geteuid() == 0
    logs_dir = Path(os.path.dirname(os.path.abspath(out)))
    hidden_dir_raw = os.environ.get("CAP_HIDDEN") or str(here / "hidden")
    hidden_dir = Path(hidden_dir_raw) if hidden_dir_raw else None

    oracle_priv = Path(tempfile.mkdtemp(prefix="cap-oracle-priv."))
    oracle_inputs = Path(tempfile.mkdtemp(prefix="cap-oracle-in."))
    oracle_child_dir: Path | None = None
    child_tmp: Path | None = None
    logs_prev_mode: int | None = None

    try:
        os.chmod(oracle_priv, 0o700)
        os.chmod(oracle_inputs, 0o755)
        if is_root:
            logs_prev_mode = pb.lock_dir_0700_root(logs_dir)

        prep = _run_oracle_phase(
            oracle_src,
            oracle_priv,
            ["prepare", "--inputs-dir", str(oracle_inputs)],
            seed,
        )
        if prep.returncode != 0:
            sys.stderr.write(prep.stderr or prep.stdout or "")
            sys.exit(f"run_tests.py: oracle prepare failed (exit {prep.returncode})")

        # Lock oracle_inputs strictly read-only (0555 dirs, 0444 files) before any agent code runs.
        for top, dirs, files in os.walk(oracle_inputs):
            for fname in files:
                os.chmod(os.path.join(top, fname), 0o444)
            for dname in dirs:
                os.chmod(os.path.join(top, dname), 0o555)
        os.chmod(oracle_inputs, 0o555)

        pb.prepare_writable_app_excluding_hidden(Path(app), hidden_dir=hidden_dir)

        pre_pids = pb.snapshot_pre_spawn_pids(is_root=is_root, agent_uid=pb.DEFAULT_AGENT_UID)
        actual_priv_path = oracle_priv / "actual.json"
        results_doc: dict[str, Any] | None = None

        if tier == "1":
            oracle_child_dir = Path(tempfile.mkdtemp(prefix="cap-oracle-child."))
            child_tmp = Path(tempfile.mkdtemp(prefix="cap-oracle-tmp."))
            if is_root:
                os.chown(oracle_child_dir, pb.DEFAULT_AGENT_UID, pb.DEFAULT_AGENT_GID)
                os.chown(child_tmp, pb.DEFAULT_AGENT_UID, pb.DEFAULT_AGENT_GID)
            os.chmod(oracle_child_dir, 0o700)
            os.chmod(child_tmp, 0o700)
            child_results_path = oracle_child_dir / "results.json"
            child_actual_path = oracle_child_dir / "actual.json"
            child_env = pb.sanitize_child_env(os.environ)
            child_env.update({
                "CAP_ORACLE_INPUTS": str(oracle_inputs),
                "CAP_ORACLE_ACTUAL": str(child_actual_path),
                "TMPDIR": str(child_tmp),
                "HOME": str(child_tmp),
            })
            preexec = (
                pb.make_preexec_fn(
                    drop_to_uid=pb.DEFAULT_AGENT_UID if is_root else None,
                    drop_to_gid=pb.DEFAULT_AGENT_GID if is_root else None,
                )
                if is_linux
                else None
            )
            proc = subprocess.Popen(
                [sys.executable, "-I", str(Path(__file__).resolve()), "--_child-suite", runner, app, str(child_results_path), *targets],
                env=child_env,
                start_new_session=True,
                preexec_fn=preexec,
            )
        else:
            # Tier 2: measuring child stays root with PR_SET_DUMPABLE=0; agent grandchildren drop via IsolatedGraderSession.
            child_results_path = oracle_priv / "child_results.json"
            child_actual_path = actual_priv_path
            child_env = pb.sanitize_child_env(os.environ)
            child_env.update({
                "CAP_ORACLE_INPUTS": str(oracle_inputs),
                "CAP_ORACLE_ACTUAL": str(actual_priv_path),
                "CAP_LOGS": str(logs_dir),
                "CAP_HIDDEN": str(hidden_dir) if hidden_dir is not None else "",
            })
            proc = subprocess.Popen(
                [sys.executable, "-I", str(Path(__file__).resolve()), "--_child-suite-tier2", runner, app, str(child_results_path), *targets],
                env=child_env,
                start_new_session=True,
            )

        proc.wait()
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass

        target_uid = pb.DEFAULT_AGENT_UID if is_root else os.geteuid()
        survivors = pb.sweep_survivors(target_uid=target_uid, baseline_pids=pre_pids)
        if survivors:
            results_doc = {"outcomes": {}, "foreign": [f"survivor_process:{','.join(map(str, sorted(survivors)))}"]}
        else:
            if tier == "1" and child_actual_path.is_file() and not child_actual_path.is_symlink():
                shutil.copyfile(child_actual_path, actual_priv_path)
                os.chmod(actual_priv_path, 0o600)
            if child_results_path.is_file() and not child_results_path.is_symlink():
                try:
                    loaded = json.loads(child_results_path.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict) and isinstance(loaded.get("outcomes"), dict) and isinstance(loaded.get("foreign"), list):
                        results_doc = loaded
                except (OSError, ValueError):
                    results_doc = None
            if oracle_child_dir is not None and oracle_child_dir.exists():
                shutil.rmtree(oracle_child_dir, ignore_errors=True)
                oracle_child_dir = None

        if results_doc is not None and not results_doc["foreign"]:
            grade_out = oracle_priv / "grade.json"
            grade = _run_oracle_phase(
                oracle_src,
                oracle_priv,
                ["grade", "--inputs-dir", str(oracle_inputs), "--actual", str(actual_priv_path), "--out", str(grade_out)],
                seed,
            )
            if grade.returncode != 0 or not grade_out.is_file():
                sys.stderr.write(grade.stderr or grade.stdout or "")
                results_doc["outcomes"]["oracle.grade"] = "failed"
            else:
                try:
                    grade_doc = json.loads(grade_out.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    grade_doc = None
                if not isinstance(grade_doc, dict) or not isinstance(grade_doc.get("passed"), bool):
                    results_doc["outcomes"]["oracle.grade"] = "failed"
                else:
                    if isinstance(grade_doc.get("outcomes"), dict):
                        for tid, out_val in grade_doc["outcomes"].items():
                            if isinstance(tid, str) and isinstance(out_val, str):
                                results_doc["outcomes"][tid] = out_val
                    if not grade_doc["passed"]:
                        results_doc["outcomes"]["oracle.grade"] = "failed"
                    raw_metrics = grade_doc.get("metrics")
                    oracle_vals: dict[str, float] = {}
                    oracle_prov: dict[str, str] = {}
                    if isinstance(raw_metrics, dict) and raw_metrics:
                        for m_name, m_val in raw_metrics.items():
                            if isinstance(m_name, str) and not isinstance(m_val, bool) and isinstance(m_val, (int, float)):
                                fval = float(m_val)
                                if math.isfinite(fval):
                                    oracle_vals[m_name] = round(fval, 6)
                                    oracle_prov[m_name] = provenance
                    _run_and_write_metrics_once(
                        here=here,
                        app_dir=Path(app),
                        logs_dir=logs_dir,
                        hidden_dir=hidden_dir,
                        results_doc=results_doc,
                        oracle_vals=oracle_vals,
                        oracle_prov=oracle_prov,
                    )

        if results_doc is not None:
            with open(out, "w", encoding="utf-8") as f:
                json.dump(results_doc, f, indent=1, sort_keys=True)
        print(f"verify: seed={seed} source={seed_source}", flush=True)
    finally:
        if logs_prev_mode is not None:
            try:
                os.chmod(logs_dir, logs_prev_mode)
            except OSError:
                pass
        for cleanup_dir in (oracle_priv, oracle_inputs, oracle_child_dir, child_tmp):
            if cleanup_dir is not None and cleanup_dir.exists():
                for top, dirs, files in os.walk(cleanup_dir, topdown=False):
                    for fname in files:
                        try:
                            os.chmod(os.path.join(top, fname), 0o600)
                        except OSError:
                            pass
                    for dname in dirs:
                        try:
                            os.chmod(os.path.join(top, dname), 0o700)
                        except OSError:
                            pass
                try:
                    os.chmod(cleanup_dir, 0o700)
                except OSError:
                    pass
                shutil.rmtree(cleanup_dir, ignore_errors=True)


def _load_declared_collectors(here: Path) -> tuple[list[dict[str, Any]], list[str]]:
    """Return `(collector_specs, subject_allowed_executables)` declared in `collectors.json` or `metrics.json`."""
    specs: list[dict[str, Any]] = []
    allowed_clis: list[str] = []
    for fname in ("collectors.json", "metrics.json"):
        p = here / fname
        if p.is_symlink():
            raise RuntimeError(f"FAIL-CLOSED: refused symlink collector config: {p}")
        if not p.is_file():
            continue
        doc = json.loads(p.read_text(encoding="utf-8"))
        if not isinstance(doc, dict):
            if fname == "collectors.json":
                raise RuntimeError(f"FAIL-CLOSED: {p} must be a JSON object")
            continue
        raw_clis = doc.get("allowed_cli_executables")
        if isinstance(raw_clis, list):
            allowed_clis.extend(str(x) for x in raw_clis if isinstance(x, str))
        if fname == "collectors.json":
            raw_list = doc.get("collectors")
            if raw_list is None:
                continue
            if not isinstance(raw_list, list):
                raise RuntimeError(f"FAIL-CLOSED: {p} 'collectors' must be a list")
            for entry in raw_list:
                specs.append(entry)
        else:
            raw_list = doc.get("metrics")
            if isinstance(raw_list, list):
                for entry in raw_list:
                    if isinstance(entry, dict) and entry.get("source") == "collector" and isinstance(entry.get("command"), dict):
                        specs.append(entry)
    return specs, allowed_clis


def _load_metric_collectors_module(here: Path) -> Any:
    """Load `run_metric_collectors.py` by explicit path via `importlib` (zero `sys.path` mutation)."""
    candidates = (
        here / "run_metric_collectors.py",
        here.parent.parent.parent / "cap_harbor" / "run_metric_collectors.py",
    )
    target = next((c for c in candidates if c.is_file() and not c.is_symlink()), None)
    if target is None:
        raise RuntimeError(f"FAIL-CLOSED: run_metric_collectors.py not found near {here}")
    mod_name = "_cap_run_metric_collectors"
    if mod_name in sys.modules:
        return sys.modules[mod_name]
    spec = importlib.util.spec_from_file_location(mod_name, str(target))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"FAIL-CLOSED: unable to load {target}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)
    return mod


def _run_and_write_metrics_once(
    *,
    here: Path,
    app_dir: Path,
    logs_dir: Path,
    hidden_dir: Path | None,
    results_doc: dict[str, Any] | None,
    oracle_vals: dict[str, float],
    oracle_prov: dict[str, str],
) -> None:
    """Single writer of `metric-values.json` and `metric-provenance.json` (Option (a)).

    Runs declared Tier-2 `parent-process` collectors (if any), merges them with any oracle
    metrics under a fail-closed no-duplicate rule (collectors can never overwrite oracle values),
    and writes both JSON files atomically once.
    """
    try:
        specs, allowed_clis = _load_declared_collectors(here)
    except Exception as exc:
        sys.stderr.write(f"run_tests.py: invalid collector config: {exc}\n")
        if results_doc is not None:
            results_doc.setdefault("outcomes", {})["collectors.run"] = "failed"
        return
    collector_vals: dict[str, float] = {}
    collector_prov: dict[str, str] = {}
    if specs:
        rmc = _load_metric_collectors_module(here)
        try:
            collector_vals, collector_prov = rmc.run_collectors(
                specs=specs,
                app_dir=app_dir,
                logs_dir=logs_dir,
                hidden_dir=hidden_dir,
                tests_dir=here,
                subject_allowed_executables=allowed_clis,
                process_boundary_path=here / "process_boundary.py",
            )
            merged_vals, merged_prov = rmc.merge_metric_outputs(
                oracle_vals,
                oracle_prov,
                collector_vals,
                collector_prov,
            )
            rmc.write_metric_files_atomic(logs_dir=logs_dir, values=merged_vals, provenance=merged_prov)
        except Exception as exc:
            sys.stderr.write(f"run_tests.py: collector failed: {exc}\n")
            if results_doc is not None:
                results_doc.setdefault("outcomes", {})["collectors.run"] = "failed"
                if isinstance(exc, rmc.CollectorIntegrityError):
                    results_doc.setdefault("foreign", []).append(f"collector_integrity:{exc}")
            return
        return

    if oracle_vals:
        (logs_dir / "metric-values.json").write_text(
            json.dumps(oracle_vals, sort_keys=True),
            encoding="utf-8",
        )
        (logs_dir / "metric-provenance.json").write_text(
            json.dumps(oracle_prov, sort_keys=True),
            encoding="utf-8",
        )


def main() -> None:
    here = Path(__file__).resolve().parent
    if len(sys.argv) >= 5 and sys.argv[1] in ("--_child-suite", "--_child-suite-tier2"):
        tier2 = sys.argv[1] == "--_child-suite-tier2"
        runner, app, out, targets = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5:]
        _run_suite_in_process(runner, app, out, targets, tier2_check=tier2, here=here)
        return

    runner, app, out, targets = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
    oracle_path = here / "oracle_eval.py"
    if oracle_path.exists() or oracle_path.is_symlink():
        _run_split_phase_oracle(runner, app, out, targets, here=here, oracle_path=oracle_path)
        return

    # Even without oracle_eval.py, refuse unapproved CAP_EVAL_SEED overrides fail-closed.
    if os.environ.get("CAP_EVAL_SEED", "").strip():
        _resolve_oracle_seed()

    has_collectors_cfg = (here / "collectors.json").exists() or (here / "collectors.json").is_symlink()
    if not has_collectors_cfg:
        specs, _ = _load_declared_collectors(here)
        if not specs:
            _run_suite_in_process(runner, app, out, targets)
            return

    # Declarative collectors present without oracle_eval.py: run the test suite in a child
    # process so this parent remains 100% untainted (zero /app modules in sys.modules) for
    # IsolatedGraderSession, then execute collectors and write metric files once.
    subprocess.run(
        [sys.executable, "-I", str(Path(__file__).resolve()), "--_child-suite", runner, app, out, *targets],
        check=False,
    )
    results_doc: dict[str, Any] | None = None
    out_path = Path(out)
    if out_path.is_file() and not out_path.is_symlink():
        try:
            loaded = json.loads(out_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and isinstance(loaded.get("outcomes"), dict) and isinstance(loaded.get("foreign"), list):
                results_doc = loaded
        except (OSError, ValueError):
            results_doc = None
    logs_dir = Path(os.path.dirname(os.path.abspath(out)))
    hidden_dir_raw = os.environ.get("CAP_HIDDEN") or str(here / "hidden")
    hidden_dir = Path(hidden_dir_raw) if hidden_dir_raw else None
    if results_doc is not None and not results_doc["foreign"]:
        _run_and_write_metrics_once(
            here=here,
            app_dir=Path(app),
            logs_dir=logs_dir,
            hidden_dir=hidden_dir,
            results_doc=results_doc,
            oracle_vals={},
            oracle_prov={},
        )
        out_path.write_text(json.dumps(results_doc, indent=1, sort_keys=True), encoding="utf-8")


if __name__ == "__main__":
    main()
