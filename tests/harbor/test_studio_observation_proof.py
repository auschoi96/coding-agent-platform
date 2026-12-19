"""Offline upload and proof contract for the optional Studio observation verifier."""

import importlib.util
import json
import subprocess
import sys

import pytest
from conftest import HARBOR_DIR

from cap_harbor import benchmark_gen as bg

BASE = HARBOR_DIR / "task-template" / "from-session"
STUDIO = BASE.parent / "studio-observation-v1"
GATE = "checks.test_task.T.test_required"
SIDE = "checks.test_task.T.test_detail"
OTHER = "checks.test_task.T.test_extra"
MARKER = "missing_observation.detail"
LEGACY_GOOD = {"reward": 1, "integrity": 1, "metric.core": 1.0, "metric.detail": 1.0}
LEGACY_ZERO = {"reward": 0, "integrity": 1, "metric.core": 0.0, "metric.detail": 0.0}
GOOD = {**LEGACY_GOOD, "required_failures": 0}
ZERO = {**LEGACY_ZERO, "required_failures": 1}
ABSENT = {"reward": 0, "integrity": 1, "required_failures": 1, "metric.core": 0.0, MARKER: 1.0}


@pytest.fixture
def metrics():
    return {
        "schema_version": 2,
        "metrics": {
            "core": {"description": "Required", "kind": "gating", "tests": [GATE]},
            "detail": {"description": "Optional", "kind": "side", "source": "tests", "tests": [SIDE]},
        },
    }


def _copy_pair(task, template):
    for rel in bg.TEMPLATE_PARITY_FILES:
        (task / rel).write_bytes((template / rel).read_bytes())


@pytest.fixture
def task(tmp_path, metrics):
    root = tmp_path / "_tasks_staging" / "upload"
    for rel in ("tests", "solution", "environment/base"):
        (root / rel).mkdir(parents=True)
    for rel in ("task.toml", "environment/Dockerfile", "tests/test.sh", "tests/process_boundary.py"):
        (root / rel).write_bytes((BASE / rel).read_bytes())
    _copy_pair(root, STUDIO)
    (root / "instruction.md").write_text("Implement the required check.\n")
    (root / "solution/solve.sh").write_text("#!/bin/bash\nexit 0\n")
    (root / "tests/expected_tests.json").write_text(json.dumps({"tests": [GATE, SIDE]}))
    (root / "tests/metrics.json").write_text(json.dumps(metrics))
    return root


def _scan(task):
    return bg.scan_uploaded_task(task, BASE, code_dir=HARBOR_DIR)


def _proof(task, metrics, good=GOOD, nop=ABSENT, weak=ABSENT, script_errors=None):
    return bg._evaluate_uploaded_proof(
        HARBOR_DIR, task_dir=task, good=good, nop=nop, weak=weak,
        require_weak=True, script_errors=script_errors or {}, metrics=metrics,
    )


def test_only_swapping_the_complete_pair_changes_uploaded_proof(task, metrics):
    assert _scan(task) == []
    assert _proof(task, metrics) == (True, [])
    requested = [{"name": name} for name in metrics["metrics"]]
    issues = bg.scan_generated_task(task, BASE, HARBOR_DIR, requested_metrics=requested)
    assert any("does not match template" in issue for issue in issues)
    _copy_pair(task, BASE)
    assert _scan(task) == []
    assert not _proof(task, metrics)[0]
    assert _proof(task, metrics, good=LEGACY_GOOD, nop=LEGACY_ZERO, weak=LEGACY_ZERO) == (True, [])
    for rel in bg.TEMPLATE_PARITY_FILES:
        (task / rel).unlink()
    assert not _proof(task, metrics)[0]  # Hand-written tasks cannot assert absence either.


@pytest.mark.parametrize("rel", bg.TEMPLATE_PARITY_FILES)
@pytest.mark.parametrize("change", ["mixed", "altered", "symlink", "missing"])
def test_invalid_pair_never_opts_in(task, metrics, rel, change):
    member = task / rel
    member.unlink()
    if change == "mixed":
        member.write_bytes((BASE / rel).read_bytes())
    elif change == "altered":
        member.write_bytes((STUDIO / rel).read_bytes() + b"\n")
    elif change == "symlink":
        member.symlink_to(STUDIO / rel)
    assert _scan(task)
    assert not _proof(task, metrics)[0]


def test_studio_reference_must_be_independent_and_regular(task, tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "path", sys.path.copy())
    kit = tmp_path / "kit"
    trusted = kit / "task-template" / STUDIO.name
    original = trusted.parent / BASE.name
    (original / "tests").mkdir(parents=True)
    _copy_pair(original, BASE)
    boundary = "tests/process_boundary.py"
    (original / boundary).write_bytes((BASE / boundary).read_bytes())
    (trusted / "tests").mkdir(parents=True)
    _copy_pair(trusted, STUDIO)
    assert not bg.scan_uploaded_task(task, original, code_dir=kit)
    reference = trusted / "tests/run_tests.py"
    reference.unlink()
    reference.symlink_to(task / "tests/run_tests.py")
    assert bg.scan_uploaded_task(task, original, code_dir=kit)
    reference.unlink()
    assert bg.scan_uploaded_task(task, original, code_dir=kit)
    assert bg.scan_uploaded_task(task, task, code_dir=kit)


def test_pair_does_not_exempt_other_verifier_files(task):
    (task / "tests/process_boundary.py").write_text("# altered\n")
    (task / "tests/extra.py").write_text("self.skipTest('missing')\n")
    issues = _scan(task)
    assert any("process_boundary.py does not match" in issue for issue in issues)
    assert any("extra.py: contains disallowed test_hook" in issue for issue in issues)


@pytest.mark.parametrize("case", ["absent", "v1", "unknown", "only_side", "collector"])
def test_pair_requires_valid_v2_test_metrics_with_a_gate(task, metrics, case):
    path = task / "tests/metrics.json"
    if case == "absent":
        path.unlink()
    else:
        if case == "v1":
            metrics = {"core": {"description": "Required", "tests": [GATE]}}
        elif case == "unknown":
            metrics["metrics"]["detail"]["tests"] = [OTHER]
        elif case == "only_side":
            del metrics["metrics"]["core"]
        elif case == "collector":
            metrics["metrics"]["detail"] = {"kind": "side", "description": "Notes", "source": "collector"}
        path.write_text(json.dumps(metrics))
    assert any("metrics.json" in issue for issue in _scan(task))


def test_required_tests_work_without_any_side_metrics(task, metrics):
    del metrics["metrics"]["detail"]
    (task / "tests/metrics.json").write_text(json.dumps(metrics))
    (task / "tests/expected_tests.json").write_text(json.dumps({"tests": [GATE]}))
    assert _scan(task) == []
    good = {"reward": 1, "integrity": 1, "required_failures": 0, "metric.core": 1}
    bad = {"reward": 0, "integrity": 1, "required_failures": 1, "metric.core": 0}
    assert _proof(task, metrics, good=good, nop=bad, weak=bad) == (True, [])
    assert not _proof(task, metrics, good=good, nop=ABSENT, weak=bad)[0]
    del bad["required_failures"]
    assert not _proof(task, metrics, good=good, nop=bad, weak=bad)[0]


@pytest.mark.parametrize("case", ["good", "nop", "weak"])
def test_every_proof_case_needs_a_valid_count_even_without_absence(task, metrics, case):
    for negative in (ZERO, ABSENT):
        rows = {"good": GOOD, "nop": negative, "weak": negative}
        row = rows[case].copy()
        rows[case] = row
        del row["required_failures"]
        ok, errors = _proof(task, metrics, **rows)
        assert not ok and any(e.startswith(case + ":") and "required_failures" in e for e in errors)
        wrong = 1 if case == "good" else 0
        for invalid in (wrong, True, False, None, "1", -1, 0.5, float("nan"), float("inf"), 10**400):
            row["required_failures"] = invalid
            ok, errors = _proof(task, metrics, **rows)
            assert not ok and any(e.startswith(case + ":") for e in errors)
        row["required_failures"] = 0.0 if case == "good" else 1.0
        assert _proof(task, metrics, **rows) == (True, [])


@pytest.mark.parametrize("case", ["good", "nop", "weak"])
@pytest.mark.parametrize("value", [1, 0, False, None, "1"])
def test_studio_incomplete_presence_rejects_otherwise_valid_scores(metrics, case, value):
    evaluate = bg._load_evaluate_three_point(HARBOR_DIR)
    for studio, good, negative in ((True, GOOD, ZERO), (True, GOOD, ABSENT), (False, LEGACY_GOOD, LEGACY_ZERO)):
        rows = {"good": good, "nop": negative, "weak": negative}
        rows[case] = {**rows[case], "studio_incomplete": value}
        ok, errors = evaluate(**rows, metrics=metrics, allow_missing_observations=studio)
        assert not ok and any(e.startswith(case + ":") and "studio_incomplete" in e for e in errors)


def test_optional_weak_is_checked_when_present_and_nop_always_needs_evidence(metrics):
    evaluate = bg._load_evaluate_three_point(HARBOR_DIR)
    assert evaluate(LEGACY_GOOD, LEGACY_ZERO, metrics=metrics) == (True, [])
    options = {"metrics": metrics, "allow_missing_observations": True}
    assert evaluate(GOOD, ZERO, **options) == (True, [])
    assert not evaluate(GOOD, LEGACY_ZERO, **options)[0]
    assert not evaluate(GOOD, ZERO, LEGACY_ZERO, **options)[0]


def test_unmarked_or_null_scores_fail_even_with_opt_in(task, metrics):
    evaluate = bg._load_evaluate_three_point(HARBOR_DIR)
    assert not evaluate(GOOD, ABSENT, ZERO, metrics=metrics)[0]
    assert evaluate(GOOD, ABSENT, metrics=metrics, allow_missing_observations=True) == (True, [])
    for case in ("nop", "weak"):
        for row in (
            {k: v for k, v in ZERO.items() if k != "metric.detail"},
            {**ZERO, "metric.detail": None},
            {**ABSENT, "metric.detail": None},
            {**ZERO, MARKER: 1},
            {**ZERO, "missing_observation": 1},
            {**ZERO, "missing_observation.unknown": 1},
            {**ZERO, "missing_observation.core": 1},
        ):
            ok, errors = _proof(task, metrics, **{case: row})
            assert not ok and any(error.startswith(case + ":") for error in errors)


@pytest.mark.parametrize("invalid", [0, -1, 0.5, 2, True, "1", None, float("nan"), float("inf")])
def test_marker_must_be_numeric_one(task, metrics, invalid):
    assert not _proof(task, metrics, nop={**ABSENT, MARKER: invalid})[0]


@pytest.mark.parametrize("kind", ["gating", "side", "continuous"])
def test_no_absence_for_any_shared_test_even_with_other_unique_tests(task, metrics, kind):
    metrics["metrics"]["detail"]["tests"].append(OTHER)
    metrics["metrics"]["shared"] = {"kind": kind, "tests": [SIDE], "description": "Shared"}
    good = {**GOOD, "metric.shared": 1}
    row = {**ABSENT, "metric.shared": 0}
    assert not _proof(task, metrics, good=good, nop=row, weak=row)[0]


def test_collector_continuous_and_required_metrics_cannot_be_absent(task, metrics):
    for entry in (
        {"kind": "side", "source": "collector"},
        {"kind": "continuous", "tests": [SIDE]},
        {"kind": "gating", "tests": [SIDE]},
    ):
        metrics["metrics"]["detail"] = {"description": "Detail", **entry}
        assert not _proof(task, metrics)[0]


def test_markers_cannot_pass_bad_controls_or_mask_direction(task, metrics):
    missing_good = {**ABSENT, "reward": 1, "required_failures": 0, "metric.core": 1}
    for good in (missing_good, {**GOOD, MARKER: 1}, {**GOOD, "metric.detail": 0}):
        assert not _proof(task, metrics, good=good)[0]
    for case in ("nop", "weak"):
        assert not _proof(task, metrics, script_errors={case: "control crashed"})[0]
        for negative in (ZERO, ABSENT):
            for change in ({"reward": 1}, {"integrity": 0}, {"metric.core": 1}, {"metric.core": None}):
                assert not _proof(task, metrics, **{case: {**negative, **change}})[0]
        assert not _proof(task, metrics, **{case: None})[0]
    ok, errors = _proof(task, metrics, weak={**ABSENT, "metric.core": 1})
    assert not ok and any("no declared non-side metric separated" in e for e in errors)
    metrics["metrics"]["detail"]["direction"] = "lower_is_better"
    ok, errors = _proof(task, metrics, weak=ZERO)
    assert not ok and any("inverted" in e for e in errors)


def _score(task, results):
    tests = task / "tests"
    reward = results.with_name("reward.json")
    code = (tests / "verify.sh").read_text().split("<<'PY'\n", 1)[1].split("\nPY\n")[0]
    subprocess.run(
        [sys.executable, "-I", "-", results, tests / "expected_tests.json", reward, tests / "metrics.json"],
        input=code, text=True, cwd=results.parent, check=True, timeout=20,
    )
    return json.loads(reward.read_text())


@pytest.mark.parametrize("gate", ["loader", "omitted", "error", "skipped", "missing_observation", "failed"])
@pytest.mark.parametrize("side", ["failed", "missing_observation"])
def test_negative_controls_require_executed_assertions(task, metrics, tmp_path, gate, side):
    """Run fixed synthetic fixtures through the uploaded runner, scorer and proof evaluator."""
    app = tmp_path / "app"
    checks = app / "checks"
    checks.mkdir(parents=True)
    (checks / "__init__.py").write_text("")
    bodies = {
        "failed": "self.fail('wrong answer')",
        "error": "raise RuntimeError('broken check')",
        "skipped": "self.skipTest('unavailable')",
        "missing_observation": "raise MissingObservation()",
    }
    source = (
        "import unittest\nfrom cap_observation import MissingObservation\n"
        "class T(unittest.TestCase):\n"
        f"    def test_detail(self): {bodies[side]}\n"
    )
    if gate in bodies:
        source += f"    def test_required(self): {bodies[gate]}\n"
    if gate != "loader":
        (checks / "test_task.py").write_text(source)
    results = tmp_path / "results.json"
    subprocess.run(
        [sys.executable, "-I", task / "tests/run_tests.py", "unittest", app, results, "checks.test_task"],
        env={"CAP_HIDDEN": str(app), "CAP_BASE": str(tmp_path / "base")},
        cwd=tmp_path, check=True, timeout=20,
    )
    outcomes = json.loads(results.read_text())["outcomes"]
    if gate == "loader":
        assert GATE not in outcomes and "error" in outcomes.values()
    else:
        assert outcomes == ({SIDE: side} if gate == "omitted" else {SIDE: side, GATE: gate})
    row = _score(task, results)
    expected = ABSENT if outcomes.get(SIDE) == "missing_observation" else ZERO
    if gate == "failed":
        assert row == expected
        assert _proof(task, metrics, nop=row, weak=row) == (True, [])
    else:
        incomplete = {**expected, "studio_incomplete": 1}
        del incomplete["required_failures"]
        del incomplete["metric.core"]
        if gate == "loader":
            del incomplete["metric.detail"]
        assert row == incomplete
        for case in ("nop", "weak"):
            ok, errors = _proof(task, metrics, **{case: row})
            assert not ok and any(e.startswith(case + ":") and "required_failures" in e for e in errors)
            assert any(e.startswith(case + ":") and "studio_incomplete" in e for e in errors)


def test_scorer_distinguishes_failed_check_from_absent_evidence(task, metrics, tmp_path):
    """Feed the kit's actual scoring block two independent side checks on the same control."""
    metrics["metrics"]["extra"] = {"kind": "side", "description": "Extra", "tests": [OTHER]}
    (task / "tests/expected_tests.json").write_text(json.dumps({"tests": [GATE, SIDE, OTHER]}))
    (task / "tests/metrics.json").write_text(json.dumps(metrics))
    assert _scan(task) == []
    outcomes = {GATE: "failed", SIDE: "missing_observation", OTHER: "failed"}
    results = tmp_path / "results.json"
    results.write_text(json.dumps({"outcomes": outcomes, "foreign": []}))
    row = _score(task, results)
    assert row == {**ABSENT, "metric.extra": 0.0}
    good = {**GOOD, "metric.extra": 1.0}
    assert _proof(task, metrics, good=good, nop=row, weak=row) == (True, [])


def test_prove_uploaded_preserves_markers_and_measured_zeroes(task, tmp_path, capsys, monkeypatch):
    (task / "solution/weak.sh").write_text("#!/bin/bash\nexit 0\n")
    rewards = {"good": GOOD, "nop": ABSENT, "weak": ZERO}
    monkeypatch.setattr(bg, "_run_proof_cases_parallel", lambda **kwargs: (rewards, {}, []))

    def lint_only(cmd, cwd):
        assert cmd[3] == "lint"
        return subprocess.CompletedProcess(cmd, 0, "", "")

    report = bg.prove_uploaded_task(
        volume_root=tmp_path, code_dir=HARBOR_DIR, task_dir=task, proof_id="synthetic",
        task_slug="demo", model="", trial_secret="", trial_client_id="", runner=lint_only,
    )
    saved = json.loads((tmp_path / "_uploaded_proofs/synthetic/report.json").read_text())
    assert saved == report
    assert saved["status"] == "passed"
    assert saved["proof"] == {**rewards, "passed": True, "errors": []}
    bg._print_report_summary(report, id_key="proof_id")
    summary = json.loads(capsys.readouterr().out.split("metrics_json=")[1])
    scores = {item["name"]: item for item in summary}
    assert "nop" not in scores["detail"]
    assert scores["detail"]["weak"] == 0.0


@pytest.fixture
def cli(task, monkeypatch):
    """Exercise the shipped CLI on macOS without running any task or solution script."""
    spec = importlib.util.spec_from_file_location("studio_cli", BASE / "tests/prove_three_point.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    rows = {"good": GOOD, "nop": ABSENT, "weak": ZERO}
    errors = {}

    def run_case(task_dir, base_dir, case_dir, solution_script, *, python_dir):
        case = case_dir.name
        return "", rows[case], errors.get(case), [GATE, SIDE] if case == "good" else []

    (task / "solution/weak.sh").write_text("#!/bin/bash\nexit 0\n")
    monkeypatch.setattr(module, "_has_gnu_coreutils", lambda: True)
    monkeypatch.setattr(module, "_run_case", run_case)
    monkeypatch.setattr(sys, "argv", [module.__file__, str(task)])
    return module, rows, errors


def test_cli_preserves_v2_and_distinguishes_absence_from_zero(cli, task, metrics, capsys):
    module, rows, _ = cli
    doc, error = module._load_task_metrics(task)
    assert error is None and doc["schema_version"] == 2
    result = module.prove_task(task)
    assert (result["passed"], result["errors"]) == _proof(task, metrics, **rows) == (True, [])
    assert result["metrics"]["detail"] == {"description": "Optional", "tests": [SIDE], "good": 1.0, "weak": 0.0}
    module.main()
    summary = json.loads(capsys.readouterr().out)
    assert summary["passed"] and summary["nop"] == ABSENT and summary["weak"] == ZERO


@pytest.mark.parametrize("case", ["good", "nop", "weak"])
def test_cli_rejects_incomplete_measured_proofs_and_case_errors(cli, task, metrics, case, capsys):
    module, rows, errors = cli
    rows["nop"] = ZERO
    original = rows[case]
    rows[case] = {k: v for k, v in original.items() if k != "required_failures"}
    with pytest.raises(SystemExit) as exit_info:
        module.main()
    assert exit_info.value.code == 1
    result = json.loads(capsys.readouterr().out)
    assert not result["passed"]
    assert (result["passed"], result["errors"]) == _proof(task, metrics, **rows)
    rows[case] = original
    errors[case] = "case aborted"
    result = module.prove_task(task)
    assert not result["passed"] and f"{case}: case aborted" in result["errors"]


@pytest.mark.parametrize("version", [None, 1, 2])
def test_cli_legacy_unmarked_rows_and_optional_weak(cli, task, version):
    module, rows, _ = cli
    _copy_pair(task, BASE)
    (task / "solution/weak.sh").unlink()
    path = task / "tests/metrics.json"
    if version is None:
        path.unlink()
    elif version == 1:
        path.write_text(json.dumps({"core": {"description": "Required", "tests": [GATE]}}))
    rows.update(good=LEGACY_GOOD, nop=LEGACY_ZERO)
    result = module.prove_task(task)
    assert result["passed"] and not result["has_weak"]
    assert set(result["metrics"]) == {None: set(), 1: {"core"}, 2: {"core", "detail"}}[version]
    rows["nop"] = ZERO
    assert not module.prove_task(task)["passed"]


@pytest.mark.parametrize("rel", bg.TEMPLATE_PARITY_FILES)
@pytest.mark.parametrize("change", ["mixed", "altered", "symlink", "missing"])
def test_cli_requires_both_independent_files(cli, task, rel, change):
    module, _, _ = cli
    member = task / rel
    member.unlink()
    if change == "mixed":
        member.write_bytes((BASE / rel).read_bytes())
    elif change == "altered":
        member.write_bytes((STUDIO / rel).read_bytes() + b"\n")
        fake = task.parent / STUDIO.name
        (fake / "tests").mkdir(parents=True)
        _copy_pair(fake, task)
    elif change == "symlink":
        member.symlink_to(STUDIO / rel)
    assert not module._uses_studio_observation_pair(task)
    assert not module.prove_task(task)["passed"]


def test_cli_does_not_resolve_symlink_before_checking_trust(cli, task, tmp_path, monkeypatch, capsys):
    module, _, _ = cli
    alias = tmp_path / "alias"
    alias.symlink_to(task, target_is_directory=True)
    monkeypatch.setattr(sys, "argv", [module.__file__, str(alias)])
    with pytest.raises(SystemExit) as exit_info:
        module.main()
    assert exit_info.value.code == 1
    assert not json.loads(capsys.readouterr().out)["passed"]
    original = task / "tests"
    original.rename(task / "linked")
    original.symlink_to(task / "linked", target_is_directory=True)
    assert not module.prove_task(task)["passed"]


def test_cli_copied_evaluator_and_symlinked_reference_cannot_grant_trust(cli, task, tmp_path, monkeypatch):
    module, _, _ = cli
    copied = task / "tests/prove_three_point.py"
    copied.write_bytes((BASE / "tests/prove_three_point.py").read_bytes())
    monkeypatch.setattr(module, "__file__", str(copied))
    fake = task.parent / STUDIO.name
    (fake / "tests").mkdir(parents=True)
    _copy_pair(fake, task)
    assert not module._uses_studio_observation_pair(task)
    kit = tmp_path / "kit/task-template"
    evaluator = kit / "from-session/tests/prove_three_point.py"
    evaluator.parent.mkdir(parents=True)
    evaluator.write_bytes(copied.read_bytes())
    monkeypatch.setattr(module, "__file__", str(evaluator))
    reference = kit / STUDIO.name
    reference.symlink_to(fake, target_is_directory=True)
    assert not module._uses_studio_observation_pair(task)
    reference.unlink()
    (reference / "tests").mkdir(parents=True)
    _copy_pair(reference, STUDIO)
    runner = reference / "tests/run_tests.py"
    runner.unlink()
    runner.symlink_to(task / "tests/run_tests.py")
    assert not module._uses_studio_observation_pair(task)


@pytest.mark.parametrize("case,field,value", [
    ("good", "reward", 2), ("weak", "reward", 0.5), ("nop", "integrity", 2), ("nop", "metric.detail", 0.0),
    ("weak", "studio_incomplete", 1),
])
def test_cli_rejects_malformed_or_conflicting_studio_rows(cli, task, metrics, case, field, value):
    module, rows, _ = cli
    rows[case] = {**rows[case], field: value}
    result = module.prove_task(task)
    assert not result["passed"]
    assert (result["passed"], result["errors"]) == _proof(task, metrics, **rows)


def test_cli_refuses_pair_swapped_during_proof(cli, task, monkeypatch):
    module, _, _ = cli
    original = module._run_case

    def swap_pair(*args, **kwargs):
        _copy_pair(task, BASE)
        return original(*args, **kwargs)

    monkeypatch.setattr(module, "_run_case", swap_pair)
    result = module.prove_task(task)
    assert not result["passed"] and any("changed during proof" in e for e in result["errors"])


@pytest.mark.parametrize("name", ["metrics.json", "expected_tests.json"])
def test_cli_refuses_symlinked_metadata(cli, task, tmp_path, monkeypatch, name):
    module, _, _ = cli
    member = task / "tests" / name
    target = tmp_path / name
    member.rename(target)
    member.symlink_to(target)
    assert not module.prove_task(task)["passed"]
    if name == "expected_tests.json":
        before = target.read_bytes()
        monkeypatch.setattr(sys, "argv", [module.__file__, str(task), "--record-expected"])
        with pytest.raises(SystemExit) as exit_info:
            module.main()
        assert exit_info.value.code == 2 and target.read_bytes() == before
