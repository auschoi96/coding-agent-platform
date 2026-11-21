"""The from-pr verifier's test runner: the same file in every from-pr task (tests/run_tests.py), run by tests/verify.sh as
`python3 -I run_tests.py <runner> <app> <out.json> <targets...>`.

It records each test's outcome itself, so a pass doesn't rest on the exit code: code under test that exits early (os._exit(0) at import)
leaves no results file, and verify.sh then scores 0. Against modules the agent adds to shadow real ones:
- `-I` keeps the working directory, PYTHONPATH and the user site off sys.path, and the task's import roots (CAP_IMPORT_ROOTS, relative
  to the app, default ".") go at the end, after the standard library and site-packages. So `unittest`, `json` and every installed
  module resolve to the real ones whatever /app holds; a shadow is inert. (A repository module named like a standard or installed one
  can't be imported this way either; task creation shows it with the oracle.)
- The runner is located before it is imported, and refused if it would load from the app: in an image without pytest, an
  `/app/pytest.py` would otherwise be the runner. That is recorded as foreign, which verify.sh scores as integrity 0.

Out of scope, stated in docs/customer-tasks.md: the tests run in this process with the agent's code, so deliberate in-process forgery
(writing this runner's results itself) isn't ruled out here. Code that reads /tests or /logs/verifier is what the eval Jobs'
trajectory scan flags as grader access (evals/harbor/cap_harbor/integrity.py).
"""

import importlib.util
import json
import os
import sys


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
    sys.path.extend(roots)
    os.chdir(app)
    outcomes: dict[str, str] = {}
    foreign = [runner] if from_app(runner, app) else []
    if not foreign:
        runners[runner](targets, outcomes)
    with open(out, "w") as f:
        json.dump({"outcomes": outcomes, "foreign": foreign}, f, indent=1, sort_keys=True)


if __name__ == "__main__":
    main()
