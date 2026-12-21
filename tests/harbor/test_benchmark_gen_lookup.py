"""Uploaded proof and adoption with synthetic Studio controls, without running a job."""

import json
import subprocess

import pytest
from conftest import HARBOR_DIR

from cap_harbor import adopt_benchmark, benchmark_gen as bg


@pytest.fixture
def upload(tmp_path, monkeypatch):
    task = tmp_path / "_tasks_staging" / "lookup"
    base = HARBOR_DIR / "task-template/from-session"
    for folder in ("environment/base", "tests", "solution"):
        (task / folder).mkdir(parents=True)
    for rel in ("environment/Dockerfile", "tests/test.sh", "tests/process_boundary.py"):
        (task / rel).write_bytes((base / rel).read_bytes())
    (task / "instruction.md").write_text("Look up the matching value.\n")
    (task / "solution/solve.sh").write_text("#!/bin/bash\nexit 0\n")
    (task / "tests/expected_tests.json").write_text(json.dumps({"tests": ["match", "fallback", "format"]}))

    def prove(*, tag='"lookup"', observations=False, with_weak=True, spec=None, change=None, edit_task=None):
        pair = base.parent / "studio-observation-v1" if observations else base
        for rel in bg.TEMPLATE_PARITY_FILES:
            (task / rel).write_bytes((pair / rel).read_bytes())
        toml = (base / "task.toml").read_text()
        if tag is not None:
            toml = toml.replace("[metadata]", f"[metadata]\nstudio_lookup_metric = {tag}")
        (task / "task.toml").write_text(toml)
        if with_weak:
            (task / "solution/weak.sh").write_text("#!/bin/bash\nexit 0\n")
        metrics = {
            "format": {"description": "Format", "kind": "gating", "tests": ["format"]},
            "lookup": {"description": "Lookup", "kind": "gating", "tests": ["match", "fallback"]},
        }
        if spec is not None:
            metrics["lookup"] = {"description": "Lookup", **spec}
        (task / "tests/metrics.json").write_text(json.dumps({"schema_version": 2, "metrics": metrics}))
        if edit_task:
            edit_task(task)
        rows = {
            "good": {"reward": 1, "integrity": 1, "metric.lookup": 1, "metric.format": 1},
            "nop": {"reward": 0, "integrity": 1, "metric.lookup": 0, "metric.format": 0},
            "weak": {"reward": 0, "integrity": 1, "metric.lookup": 0.5, "metric.format": 0},
        }
        if observations:
            for case, count in (("good", 0), ("nop", 3), ("weak", 2)):
                rows[case]["required_failures"] = count
        if change:
            change(rows)

        def controls(*, cases, **kwargs):
            assert [case for case, *_ in cases] == (["good", "nop", "weak"] if with_weak else ["good", "nop"])
            if not with_weak:
                rows["weak"] = None
            return rows, {}, []

        def lint(cmd, cwd):
            assert cmd[3] == "lint"
            return subprocess.CompletedProcess(cmd, 0, "", "")

        monkeypatch.setattr(bg, "_run_proof_cases_parallel", controls)
        return bg.prove_uploaded_task(
            volume_root=tmp_path, code_dir=HARBOR_DIR, task_dir=task, proof_id="proof-lookup",
            task_slug="lookup", model="", trial_secret="", trial_client_id="", runner=lint,
        )

    return prove


def _assert_lookup_failure(report):
    assert report["status"] == "failed_proof"
    assert report["proof"]["passed"] is False
    assert report["proof"]["errors"] == [
        "studio_lookup_metric requires a test-backed 0..1 gating metric that scores 1 on good and less than 1 on weak"
    ]
    assert "studio_lookup_metric" in bg._format_failure_reason(report, id_key="proof_id")


@pytest.mark.parametrize("observations", [False, True])
@pytest.mark.parametrize("score", [0, 0.5, 1])
def test_named_gate_must_separate_even_when_format_fails(upload, tmp_path, observations, score):
    def weak(rows):
        rows["weak"]["metric.lookup"] = score
        if observations:
            rows["weak"]["required_failures"] = 3 - int(2 * score)

    report = upload(observations=observations, change=weak)
    task = tmp_path / "_tasks_staging/lookup"
    proof = tmp_path / "_uploaded_proofs/proof-lookup"
    args = dict(expected_files_manifest=bg._hash_task_tree(task), task_dir=task, code_dir=HARBOR_DIR)
    if score == 1:
        _assert_lookup_failure(report)
        with pytest.raises(ValueError, match="proof status"):
            adopt_benchmark.verify_uploaded_proof_report(proof, **args)
    else:
        assert report["status"] == "passed"
        assert report["proof"]["weak"]["metric.lookup"] == score
        assert adopt_benchmark.verify_uploaded_proof_report(proof, **args) == report


def test_only_lookup_fails_on_weak_and_only_format_fails_on_nop(upload):
    def change(rows):
        rows["weak"].update({"metric.format": 1, "required_failures": 1})
        rows["nop"].update({"metric.lookup": 1, "required_failures": 1})

    assert upload(observations=True, change=change)["status"] == "passed"


@pytest.mark.parametrize("observations", [False, True])
def test_adoption_rechecks_legacy_reports_against_the_named_business_metric(upload, tmp_path, observations):
    report = upload(observations=observations)
    task = tmp_path / "_tasks_staging/lookup"
    proof = tmp_path / "_uploaded_proofs/proof-lookup"
    report["proof"]["weak"]["metric.lookup"] = 1
    (proof / "report.json").write_text(json.dumps(report))
    with pytest.raises(ValueError, match="revalidation"):
        adopt_benchmark.verify_uploaded_proof_report(
            proof, expected_files_manifest=bg._hash_task_tree(task), task_dir=task, code_dir=HARBOR_DIR,
        )


def test_weak_failure_on_a_shared_check_cannot_demonstrate_the_business_rule(upload):
    _assert_lookup_failure(upload(spec={"kind": "gating", "tests": ["format"]}))


@pytest.mark.parametrize("case", ["good", "weak", "nop"])
def test_hand_built_incomplete_results_never_authorize_adoption_or_proof(upload, tmp_path, case):
    report = upload()
    task = tmp_path / "_tasks_staging/lookup"
    proof = tmp_path / "_uploaded_proofs/proof-lookup"
    for rel in bg.TEMPLATE_PARITY_FILES:
        (task / rel).unlink()
    report["proof"][case]["studio_incomplete"] = 1
    report["files_manifest"] = bg._hash_task_tree(task)
    (proof / "report.json").write_text(json.dumps(report))
    rows = {k: report["proof"][k] for k in ("good", "nop", "weak")}
    passed, errors = bg._evaluate_uploaded_proof(
        HARBOR_DIR, task_dir=task, metrics=report["metrics"], script_errors={}, require_weak=True, **rows
    )
    assert not passed and "studio_incomplete" in str(errors)
    with pytest.raises(ValueError, match="revalidation"):
        adopt_benchmark.verify_uploaded_proof_report(
            proof, expected_files_manifest=report["files_manifest"], task_dir=task, code_dir=HARBOR_DIR,
        )


@pytest.mark.parametrize("tag", ['""', '" lookup "', '"unknown"', '["lookup"]', "false", "1"])
def test_invalid_tag_cannot_select_another_metric(upload, tag):
    _assert_lookup_failure(upload(tag=tag))


@pytest.mark.parametrize("spec", [
    {"kind": "side", "tests": ["match"]},
    {"kind": "continuous", "tests": ["match"]},
    {"kind": "gating", "direction": "lower_is_better", "tests": ["match"]},
    {"kind": "gating", "source": "collector", "provenance": "parent-process"},
])
def test_lookup_requires_test_backed_gate(upload, spec):
    _assert_lookup_failure(upload(spec=spec))


@pytest.mark.parametrize("case,value", [
    ("good", None), ("good", True), ("good", 0.99), ("good", 2),
    ("weak", None), ("weak", False), ("weak", "0"), ("weak", -0.1),
    ("weak", float("nan")), ("weak", float("inf")), ("weak", 10**400),
])
def test_invalid_lookup_evidence(upload, case, value):
    def change(rows):
        if value is None:
            del rows[case]["metric.lookup"]
        else:
            rows[case]["metric.lookup"] = value

    _assert_lookup_failure(upload(change=change))


def test_lookup_requires_weak(upload):
    _assert_lookup_failure(upload(with_weak=False))


def test_lookup_requires_weak_result(upload):
    _assert_lookup_failure(upload(change=lambda rows: rows.update(weak=None)))


def test_scores_without_metric_declaration_do_not_count(upload):
    _assert_lookup_failure(upload(edit_task=lambda task: (task / "tests/metrics.json").unlink()))


@pytest.mark.parametrize("with_weak", [False, True])
def test_untagged_proof_still_accepts_optional_weak_or_other_failed_gate(upload, with_weak):
    report = upload(tag=None, with_weak=with_weak, change=lambda rows: rows["weak"].update({"metric.lookup": 1}))
    assert report["status"] == "passed"


def test_lookup_preserves_scan_and_parity(upload):
    report = upload(observations=True, edit_task=lambda task: (task / "tests/verify.sh").write_text("# changed\n"))
    assert report["status"] == "rejected_integrity"
    assert any("does not match template" in issue for issue in report["static_issues"])


def test_lookup_preserves_invalid_range_rejection(upload):
    report = upload(spec={"kind": "gating", "tests": ["match"], "range": [0, 2]})
    assert report["status"] == "rejected_integrity"
    assert any("test-based fraction requires range" in issue for issue in report["static_issues"])


def test_lookup_still_requires_valid_nop(upload):
    report = upload(change=lambda rows: rows["nop"].update(reward=1))
    assert report["status"] == "failed_proof"
    assert any(error.startswith("nop:") for error in report["proof"]["errors"])
