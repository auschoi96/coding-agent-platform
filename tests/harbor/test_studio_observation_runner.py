"""Offline controls for the opt-in Studio unittest runner and its reward scorer."""

import json
import runpy
import subprocess
import sys
import unittest

import pytest
from conftest import HARBOR_DIR

BASE = HARBOR_DIR / "task-template" / "from-session" / "tests"
STUDIO = HARBOR_DIR / "task-template" / "studio-observation-v1" / "tests"
MISSING = "missing_observation"


def test_hardened_runner_and_verifier_bytes():
    original = (BASE / "run_tests.py").read_bytes()
    runner = (STUDIO / "run_tests.py").read_bytes()
    assert runner.startswith(original[: original.index(b"    import unittest\n")])
    assert runner.endswith(original[original.index(b"        def pytest_collectreport(") :])

    original = (BASE / "verify.sh").read_bytes()
    verifier = (STUDIO / "verify.sh").read_bytes()
    # Includes the complete shell, isolated runner invocation, parser and input checks.
    flag = b"""  echo '{"reward": 0, "integrity": 0}'"""
    assert verifier.replace(b', "studio_incomplete": 1}', b'}').startswith(original[: original.index(b"        failed = sorted(")])
    assert flag in original
    start = original.index(b"                collector_specs = ")
    end = original.index(b"                            m_tests = ", start)
    assert original[start:end] in verifier
    assert original[original.index(b"                            passed_cnt = ") : original.index(b"payload = ")] in verifier
    assert verifier.endswith(original[original.index(b"payload = ") :])


def _metric(kind, *tests):
    return {"description": "Synthetic check", "kind": kind, "source": "tests", "tests": tests}


def _v2(**metrics):
    return {"schema_version": 2, "metrics": metrics}


def _score(tmp_path, outcomes, expected, metrics, *, template=STUDIO, foreign=()):
    """Run the actual verify.sh Python block with synthetic records, also on non-GNU hosts."""
    script = (template / "verify.sh").read_text(encoding="utf-8")
    scorer, end, tail = script.split("<<'PY'\n", 1)[1].partition("\nPY\n")
    assert end and not tail
    results = tmp_path / "test-results.json"
    tests = tmp_path / "expected_tests.json"
    reward = tmp_path / "reward.json"
    doc = tmp_path / "metrics.json"
    results.write_text(json.dumps({"outcomes": outcomes, "foreign": foreign}))
    tests.write_text(json.dumps({"tests": list(expected)}))
    if metrics is not None:
        doc.write_text(json.dumps(metrics))
    reward.unlink(missing_ok=True)
    subprocess.run(
        [sys.executable, "-I", "-", results, tests, reward, doc],
        input=scorer,
        text=True,
        check=True,
        timeout=20,
        cwd=tmp_path,
    )
    return json.loads(reward.read_text())


def test_marker_is_scoped_to_loading_and_running_unittest(monkeypatch):
    name = "cap_observation"
    previous = object()
    monkeypatch.setitem(sys.modules, name, previous)
    run = runpy.run_path(str(STUDIO / "run_tests.py"))["run_unittest"]
    assert sys.modules[name] is previous

    def broken_loader(targets):
        assert issubclass(sys.modules[name].MissingObservation, Exception)
        raise RuntimeError("loader error")

    monkeypatch.setattr(unittest.defaultTestLoader, "loadTestsFromNames", broken_loader)
    with pytest.raises(RuntimeError, match="loader error"):
        run([], {})
    assert sys.modules[name] is previous


def test_only_exact_marker_can_distinguish_absence_from_zero(tmp_path):
    # The only runnable checks are these fixed synthetic grader fixtures.
    app = tmp_path / "app"
    app.mkdir()
    (app / "cap_observation.py").write_text("raise AssertionError('app module loaded')\n")
    (app / "checks.py").write_text(
        """import unittest
from cap_observation import MissingObservation

def observe():
    raise MissingObservation("no sample")

class Derived(MissingObservation):
    pass

class Checks(unittest.TestCase):
    def test_gate(self):
        self.assertEqual(1, 1)

    def test_absent(self):
        observe()

    def test_zero(self):
        self.fail("MissingObservation: missing_observation")

    def test_message(self):
        raise ValueError("missing_observation")

    def test_subclass(self):
        raise Derived()

    def test_namesake(self):
        class MissingObservation(Exception):
            pass
        raise MissingObservation()

    def test_subtest(self):
        with self.subTest():
            observe()

    def test_failed_first(self):
        with self.subTest():
            self.fail()
        observe()

    def test_error_after_failure(self):
        with self.subTest():
            self.fail()
        raise RuntimeError()

    def test_subtest_error(self):
        with self.subTest():
            raise ValueError("unreadable fixture")

    def test_subtest_error_then_failure(self):
        with self.subTest():
            raise ValueError("unreadable fixture")
        self.fail()

    def test_error_last(self):
        with self.subTest():
            observe()
        raise RuntimeError()
"""
    )
    results = tmp_path / "record.json"
    subprocess.run(
        [sys.executable, "-I", STUDIO / "run_tests.py", "unittest", app, results, "checks"],
        cwd=tmp_path,
        check=True,
        timeout=20,
        env={"CAP_HIDDEN": str(app), "CAP_BASE": str(tmp_path / "base")},
    )
    record = json.loads(results.read_text())
    prefix = "checks.Checks.test_"
    expected = {
        "gate": "passed",
        "absent": MISSING,
        "zero": "failed",
        "message": "error",
        "subclass": "error",
        "namesake": "error",
        "subtest": MISSING,
        "failed_first": "failed",
        "error_after_failure": "error",
        "subtest_error": "error",
        "subtest_error_then_failure": "error",
        "error_last": "error",
    }
    assert record == {"foreign": [], "outcomes": {prefix + key: value for key, value in expected.items()}}
    metrics = _v2(
        **{key: _metric("gating" if key == "gate" else "side", prefix + key)
           for key, outcome in expected.items() if outcome != "error"},
        errors=_metric("side", *(prefix + key for key, outcome in expected.items() if outcome == "error")),
    )
    reward = _score(tmp_path, record["outcomes"], record["outcomes"], metrics)
    assert reward == {
        "reward": 1,
        "integrity": 1,
        "required_failures": 0,
        "metric.gate": 1.0,
        "missing_observation.absent": 1.0,
        "missing_observation.subtest": 1.0,
        "metric.zero": 0.0,
        "metric.failed_first": 0.0,
        "studio_incomplete": 1,
    }
    assert type(reward["missing_observation.absent"]) is float


def test_pytest_requires_an_assertion_and_successful_teardown(tmp_path):
    (tmp_path / "test_synthetic.py").write_text("""
import pytest

@pytest.fixture()
def broken():
    yield
    raise RuntimeError()

def test_expected():
    assert 1 == 2

def test_error():
    raise ValueError("bad input")

def test_incomplete(broken):
    assert 1 == 2
""")
    results = tmp_path / "record.json"
    subprocess.run(
        [sys.executable, "-I", STUDIO / "run_tests.py", "pytest", tmp_path, results, "test_synthetic.py"],
        cwd=tmp_path, check=True, timeout=20, env={"PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1"},
    )
    assert json.loads(results.read_text())["outcomes"] == {
        "test_synthetic.py::test_expected": "failed",
        "test_synthetic.py::test_error": "error",
        "test_synthetic.py::test_incomplete": "error",
    }


def test_one_absent_constituent_with_complete_results_omits_the_whole_side_metric(tmp_path):
    outcomes = {"gate": "passed", "a": "passed", "b": "failed", "c": MISSING}
    # The v2 parser also defaults a test list without an explicit source to "tests".
    metrics = _v2(detail={"description": "Mixed", "kind": "side", "tests": ["a", "b", "c"]})
    assert _score(tmp_path, outcomes, outcomes, metrics) == {
        "reward": 1,
        "integrity": 1,
        "missing_observation.detail": 1.0,
        "studio_incomplete": 1,
    }
    outcomes["c"] = "failed"
    assert _score(tmp_path, outcomes, outcomes, metrics) == {
        "reward": 1,
        "integrity": 1,
        "metric.detail": 0.333333,
        "studio_incomplete": 1,
    }


@pytest.mark.parametrize("other", ["error", "skipped", "xfailed", "xpassed", "missing", {}, None])
def test_unusable_or_unreported_constituent_produces_neither_a_score_nor_a_marker(tmp_path, other):
    outcomes = {"gate": "passed", "a": MISSING, "b": "passed"}
    if other is not None:
        outcomes["c"] = other
    expected = ["gate", "a", "b", "c"]
    metrics = _v2(detail=_metric("side", "a", "b", "c"))
    baseline = _score(tmp_path, outcomes, expected, metrics, template=BASE)
    assert baseline == {"reward": 1, "integrity": 1, "metric.detail": 0.333333}
    assert _score(tmp_path, outcomes, expected, metrics) == {"reward": 1, "integrity": 1, "studio_incomplete": 1}


@pytest.mark.parametrize("owner", ["gating", "continuous", "side"])
@pytest.mark.parametrize("shared", ["passed", MISSING])
def test_overlap_anywhere_in_side_metric_blocks_proof_of_absence(tmp_path, owner, shared):
    metrics = _v2(detail=_metric("side", "a", "b"), shared=_metric(owner, "b"))
    outcomes = {"gate": "passed", "a": MISSING, "b": shared}
    assert _score(tmp_path, outcomes, outcomes, metrics) == {
        "reward": int(owner != "gating" or shared == "passed"),
        "integrity": 1,
        **({"required_failures": 0} if owner == "gating" and shared == "passed" else {}),
        **({"metric.shared": float(shared == "passed")} if owner == "gating" or shared == "passed" else {}),
        "studio_incomplete": 1,
    }


def test_unobservable_continuous_check_is_neither_measured_zero_nor_exempt(tmp_path):
    outcomes = {"gate": "failed", "duration": MISSING}
    metrics = _v2(check=_metric("gating", "gate"), duration=_metric("continuous", "duration"))
    assert _score(tmp_path, outcomes, outcomes, metrics) == {
        "reward": 0, "integrity": 1, "required_failures": 1, "metric.check": 0.0, "studio_incomplete": 1,
    }


@pytest.mark.parametrize("absent", ["gate", "implicit", "unexpected"])
@pytest.mark.parametrize("outcome", [MISSING, "error"])
def test_missing_or_errored_required_or_unexpected_test_fails(tmp_path, absent, outcome):
    expected = ["gate", "implicit", "side"]
    metrics = _v2(check=_metric("gating", "gate"), detail=_metric("side", "side"))
    outcomes = dict.fromkeys(expected, "passed")
    outcomes[absent] = outcome
    assert _score(tmp_path, outcomes, expected, metrics) == {
        "reward": 0,
        "integrity": 1,
        "metric.check": float(absent != "gate"),
        "studio_incomplete": 1,
        "metric.detail": 1.0,
    }


@pytest.mark.parametrize("incomplete", ["gate", "implicit"])
@pytest.mark.parametrize("outcome", [None, MISSING, "error", "skipped", "xfailed", "xpassed", "unknown", {}])
def test_one_failed_assertion_cannot_cover_an_incomplete_required_test(tmp_path, incomplete, outcome):
    expected = ["first", "gate", "implicit", "side"]
    metrics = _v2(core=_metric("gating", "first", "gate"), detail=_metric("side", "side"))
    outcomes = {"first": "failed", "gate": "passed", "implicit": "passed", "side": MISSING}
    if outcome is None:
        del outcomes[incomplete]
    else:
        outcomes[incomplete] = outcome
    assert _score(tmp_path, outcomes, expected, metrics) == {
        "reward": 0,
        "integrity": 1,
        "metric.core": 0.0 if incomplete == "gate" else 0.5,
        "studio_incomplete": 1,
        "missing_observation.detail": 1.0,
    }


def test_count_distinct_required_assertions_only_and_preserve_legacy_reward(tmp_path):
    metrics = _v2(
        core=_metric("gating", "shared", "passed"),
        second=_metric("gating", "shared"),
        detail=_metric("side", "shared", "side"),
        score=_metric("continuous", "continuous"),
    )
    outcomes = dict.fromkeys(["implicit", "shared", "side", "continuous"], "failed")
    outcomes["passed"] = "passed"
    legacy = _score(tmp_path, outcomes, outcomes, metrics, template=BASE)
    assert legacy == {
        "reward": 0, "integrity": 1, "metric.core": 0.5, "metric.second": 0.0,
        "metric.detail": 0.0, "metric.score": 0.0,
    }
    assert _score(tmp_path, outcomes, outcomes, metrics) == {**legacy, "required_failures": 2}
    for extra in ("error", "failed", MISSING):
        assert _score(tmp_path, {**outcomes, "unexpected": extra}, outcomes, metrics) == {**legacy, "studio_incomplete": 1}


@pytest.mark.parametrize("outcome", ["passed", "failed", MISSING])
def test_no_reward_without_a_required_test(tmp_path, outcome):
    outcomes = {"a": outcome, "b": "passed"}
    metrics = _v2(detail=_metric("side", "a"), count=_metric("continuous", "b"))
    row = _score(tmp_path, outcomes, outcomes, metrics)
    assert row["reward"] == 0 and "required_failures" not in row


@pytest.mark.parametrize("metrics", [None, {"result": {"description": "Legacy", "tests": ["a"]}}])
def test_old_scoring_paths_still_require_all_checks(tmp_path, metrics):
    passed = {"a": "passed"}
    original = _score(tmp_path, passed, passed, metrics, template=BASE)
    assert original["reward"] == 1
    assert _score(tmp_path, passed, passed, metrics) == {**original, "studio_incomplete": 1}
    outcomes = {"a": MISSING}
    baseline = _score(tmp_path, outcomes, outcomes, metrics, template=BASE)
    assert baseline["reward"] == 0
    assert _score(tmp_path, outcomes, outcomes, metrics) == {**baseline, "studio_incomplete": 1}
    assert _score(tmp_path, {"a": "passed", "extra": MISSING}, ["a"], metrics)["reward"] == 0


def test_invalid_declarations_results_and_foreign_modules_still_fail_closed(tmp_path):
    outcomes = {"gate": "passed", "side": MISSING}
    for ids in [(), ("side", "side"), ("side", "unknown")]:
        metrics = _v2(detail=_metric("side", *ids))
        assert _score(tmp_path, outcomes, outcomes, metrics) == {"reward": 0, "integrity": 1, "studio_incomplete": 1}
    metrics = _v2(detail=_metric("side", "side"))
    assert _score(tmp_path, [], outcomes, metrics) == {"reward": 0, "integrity": 1, "studio_incomplete": 1}
    assert _score(tmp_path, outcomes, outcomes, metrics, foreign=["unittest"]) == {"reward": 0, "integrity": 0, "studio_incomplete": 1}


def test_collector_still_requires_values_provenance_and_threshold(tmp_path):
    outcomes = {"gate": "passed", "side": MISSING}
    metrics = _v2(
        detail=_metric("side", "side"),
        coverage={
            "description": "Synthetic collector",
            "kind": "gating",
            "source": "collector",
            "provenance": "parent-process",
            "gating_threshold": 0.75,
        },
    )
    invalid = {"reward": 0, "integrity": 1, "studio_incomplete": 1}
    assert _score(tmp_path, outcomes, outcomes, metrics) == invalid
    values = tmp_path / "metric-values.json"
    values.write_text('{"coverage": 0.8}')
    assert _score(tmp_path, outcomes, outcomes, metrics) == invalid
    (tmp_path / "metric-provenance.json").write_text('{"coverage": "parent-process"}')
    for value, reward in [(0.8, 1), (0.0, 0)]:
        values.write_text(json.dumps({"coverage": value}))
        assert _score(tmp_path, outcomes, outcomes, metrics) == {
            "reward": reward,
            "integrity": 1,
            "metric.coverage": value,
            "studio_incomplete": 1,
            "missing_observation.detail": 1.0,
        }
