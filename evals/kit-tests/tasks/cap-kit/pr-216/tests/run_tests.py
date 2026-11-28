"""The from-pr verifier's test runner: the same file in every from-pr task (tests/run_tests.py), run by tests/verify.sh as
`python3 -I run_tests.py <runner> <app> <out.json> <targets...>`.

It records each test's outcome itself, so a pass doesn't rest on the exit code: code under test that exits early (os._exit(0) at import)
leaves no results file, and verify.sh then scores 0. The grader comes from the image and the code under test from the repository:
- `-I` keeps the working directory, PYTHONPATH and the user site off sys.path.
- The runner (unittest or pytest) is imported before the task's import roots are on sys.path, so it and what it loads when imported
  come from the image: an `/app/pytest.py`, `/app/_pytest/` or `/app/pluggy.py` is inert. A runner that doesn't import cleanly then is
  never imported again with the roots in place: if the app provides one, it is recorded as foreign, which verify.sh scores as
  integrity 0; otherwise the run stops with no results (reward 0), as the oracle's would when the task is made. unittest is standard
  library throughout. pytest can load more top-level modules while it runs (plugins found by entry point, pygments for markup); none
  did with pytest 7.4.4 (docs/evidence/m17-verifier-hardening.md), and one that did would run in this process like the code under test
  (docs/customer-tasks.md, Known limits).
- The import roots (CAP_IMPORT_ROOTS, relative to the app, default ".") then go right after the standard library and before
  site-packages: the standard library still wins over anything in /app, and the repository's own packages win over anything installed.
  An image whose site-packages has a `tests` package of its own, or an installed copy of the package under test, still tests the
  repository's code. (A repository module named like a standard one can't be imported this way; task creation shows it with the
  oracle.)

Out of scope, stated in docs/customer-tasks.md: the tests run in this process with the agent's code, so deliberate in-process forgery
(writing this runner's results itself) isn't ruled out here. Code that reads /tests or /logs/verifier is what the eval Jobs'
trajectory scan flags as grader access (evals/harbor/cap_harbor/integrity.py).
"""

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


def from_app(name: str, app: str) -> str | None:
    """Where `import name` would load from, if that is inside the app; None if it resolves elsewhere or not at all. Locates without
    importing, so nothing in the app runs."""
    try:
        spec = importlib.util.find_spec(name)
    except (ImportError, ValueError):
        return None
    origin = spec.origin if spec else None
    if origin and os.path.realpath(origin).startswith(os.path.realpath(app) + os.sep):
        return origin
    return None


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
    roots = [os.path.normpath(os.path.join(app, r)) for r in os.environ.get("CAP_IMPORT_ROOTS", ".").split()]
    runners = {"unittest": run_unittest, "pytest": run_pytest}
    if runner not in runners:
        sys.exit(f"run_tests.py has no runner '{runner}'")
    try:
        importlib.import_module(runner)
        failed = None
    except ImportError as e:
        failed = e
    sys.path[:] = with_roots(sys.path, roots, site_dirs())
    os.chdir(app)
    outcomes: dict[str, str] = {}
    foreign = [runner] if failed and from_app(runner, app) else []
    if failed and not foreign:
        sys.exit(f"run_tests.py: the image's {runner} doesn't import ({failed}), so no test ran")
    if not foreign:
        runners[runner](targets, outcomes)
    with open(out, "w") as f:
        json.dump({"outcomes": outcomes, "foreign": foreign}, f, indent=1, sort_keys=True)


if __name__ == "__main__":
    main()
