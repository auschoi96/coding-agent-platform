"""The from-pr verifier's test runner: the same file in every from-pr task (tests/run_tests.py), run by tests/verify.sh as
`python3 -I run_tests.py <runner> <app> <out.json> <targets...>`.

It records each test's outcome itself, so a pass doesn't rest on the exit code: code under test that exits early (os._exit(0) at import)
leaves no results file, and verify.sh then scores 0. The grader comes from the image and the code under test from the repository:
- `-I` keeps the working directory, PYTHONPATH and the user site off sys.path.
- The runner (unittest or pytest) is imported before the task's import roots are on sys.path, so it and what it loads when imported
  come from the image: an `/app/pytest.py`, `/app/_pytest/` or `/app/pluggy.py` is inert. A runner that doesn't import cleanly then is
  never imported again with the roots in place: if the app provides one, it is recorded as foreign, which verify.sh scores as
  integrity 0; otherwise the run stops with no results (reward 0), as the oracle's would when the task is made.
- Before the task's import roots are placed ahead of site-packages, any third-party site-packages module imported by the hidden tests
  (or listed in CAP_PROTECTED_MODULES) that did not exist in CAP_BASE is recorded; if adding the import roots causes that module to
  resolve inside /app, it is recorded as foreign and scored integrity 0 (closing third-party verifier shadowing).
- The import roots (CAP_IMPORT_ROOTS, relative to the app, default ".") then go right after the standard library and before
  site-packages: the standard library still wins over anything in /app, and the repository's own packages win over anything installed.
"""

import ast
import importlib.util
import json
import os
import site
import sys


def with_roots(path: list[str], roots: list[str], site_dirs: set[str]) -> list[str]:
    """`path` with `roots` inserted before its first site-packages entry: after the standard library, ahead of installed packages.
    Under -I the path is the standard library and the site-packages folders that exist, so with none there nothing installed can win
    and the roots go last."""
    first = next((i for i, p in enumerate(path) if p and os.path.normpath(p) in site_dirs), len(path))
    return path[:first] + roots + path[first:]


def site_dirs() -> set[str]:
    return {os.path.normpath(p) for p in site.getsitepackages()}


def from_app(name: str, app: str, roots: list[str] | None = None) -> str | None:
    """Where `import name` would load from, if that is inside the app; None if it resolves elsewhere or not at all. Locates without
    importing, so nothing in the app runs."""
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
    import unittest

    class Recorder(unittest.TextTestResult):
        def _record(self, test, outcome):
            outcomes[test.id()] = outcome

        def addSuccess(self, test):
            super().addSuccess(test)
            self._record(test, "passed")

        def addFailure(self, test, err):
            super().addFailure(test, err)
            self._record(test, "failed")

        def addError(self, test, err):
            super().addError(test, err)
            self._record(test, "error")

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
                self._record(test, "failed")

    suite = unittest.defaultTestLoader.loadTestsFromNames(targets)
    unittest.TextTestRunner(resultclass=Recorder, stream=sys.stdout, verbosity=1).run(suite)


def run_pytest(targets: list[str], outcomes: dict[str, str]) -> None:
    import pytest

    class Recorder:
        def pytest_runtest_logreport(self, report):
            if report.when == "call" or report.outcome != "passed":
                if report.outcome == "passed":
                    outcome = "xpassed" if hasattr(report, "wasxfail") else "passed"
                elif report.outcome == "skipped":
                    outcome = "xfailed" if hasattr(report, "wasxfail") else "skipped"
                else:
                    outcome = "failed" if report.when == "call" else "error"
                if outcomes.get(report.nodeid) in (None, "passed"):
                    outcomes[report.nodeid] = outcome

        def pytest_collectreport(self, report):
            if report.failed:
                outcomes[report.nodeid or "<collection>"] = "error"

    pytest.main([*targets, "--import-mode=importlib", "-p", "no:cacheprovider", "-q"], plugins=[Recorder()])


def main() -> None:
    runner, app, out, targets = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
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
    with open(out, "w") as f:
        json.dump({"outcomes": outcomes, "foreign": foreign}, f, indent=1, sort_keys=True)


if __name__ == "__main__":
    main()
