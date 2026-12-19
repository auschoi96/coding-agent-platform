"""Replay synthetic Studio proof reports through single and atomic batch adoption."""

import json
import subprocess

import pytest
import test_draft_benchmark_task as fixtures
from conftest import HARBOR_DIR

from cap_harbor import adopt_benchmark, benchmark_gen, draft_change


def _stage(tmp_path, monkeypatch, *, weak=True, implicit=False):
    files = fixtures._from_session_task_files("custom/observation")
    for rel in benchmark_gen.TEMPLATE_PARITY_FILES:
        files[rel] = (HARBOR_DIR / "task-template/studio-observation-v1" / rel).read_bytes()
    expected = ["core", "detail", "unclaimed"] if implicit else ["core", "detail"]
    files["tests/expected_tests.json"] = json.dumps({"tests": expected}).encode()
    files["tests/metrics.json"] = json.dumps({
        "schema_version": 2,
        "metrics": {
            "core": {"description": "Required", "kind": "gating", "tests": ["core"]},
            "detail": {"description": "Optional", "kind": "side", "tests": ["detail"]},
        },
    }).encode()
    if weak:
        files["solution/weak.sh"] = b"#!/bin/bash\nexit 0\n"
    task, user, sid, manifest = fixtures._stage_task(tmp_path / "inbox", files=files)
    rows = {
        "good": {"reward": 1, "integrity": 1, "required_failures": 0, "metric.core": 1, "metric.detail": 1},
        "nop": {"reward": 0, "integrity": 1, "required_failures": 1, "metric.core": 0, "missing_observation.detail": 1},
        "weak": {"reward": 0, "integrity": 1, "required_failures": 1, "metric.core": 0, "metric.detail": 0} if weak else None,
    }
    if implicit:
        rows["nop"]["required_failures"] = 2
    monkeypatch.setattr(benchmark_gen, "_run_proof_cases_parallel", lambda **kwargs: (rows, {}, []))

    def lint(cmd, cwd):
        assert cmd[3] == "lint"
        return subprocess.CompletedProcess(cmd, 0, "", "")

    report = benchmark_gen.prove_uploaded_task(
        volume_root=tmp_path / "sessions", staging_volume=tmp_path / "inbox", code_dir=HARBOR_DIR,
        task_dir=task, proof_id="proof-studio", task_slug="observation",
        model="", trial_secret="", trial_client_id="", runner=lint,
    )
    assert report["status"] == "passed"
    item = dict(staging_user_hash=user, staging_id=sid, task_repo="custom", task_slug="observation",
                proof_id="proof-studio", files_manifest=manifest)
    return task, item, tmp_path / "sessions/_uploaded_proofs/proof-studio/report.json", report


@pytest.mark.parametrize("batch", [False, True])
@pytest.mark.parametrize("invalid", [False, True])
def test_revalidate_before_receipt_or_batch_publication(tmp_path, monkeypatch, batch, invalid):
    task, item, path, report = _stage(tmp_path, monkeypatch)
    if invalid:
        del report["proof"]["nop"]["required_failures"]
        path.write_text(json.dumps(report))
    if batch:
        # The first item uses a legacy proof. A bad compact second item must block both.
        _, user, sid, manifest = fixtures._stage_task(
            tmp_path / "inbox", tag="legacy", files=fixtures._standard_task_files("custom/legacy"),
        )
        fixtures._write_passed_proof_report(tmp_path / "sessions", "proof-legacy", manifest)
        legacy = dict(staging_user_hash=user, staging_id=sid, task_repo="custom", task_slug="legacy",
                      proof_id="proof-legacy", files_manifest=manifest)
        item["manifest_digest"] = draft_change._canonical_manifest_digest(item.pop("files_manifest"))
        payload = {"tasks": [legacy, item]}
    else:
        payload = item
    changes = tmp_path / "changes"
    changes.mkdir()
    args = dict(
        action="draft_benchmark_task", env=fixtures.ENV, change_id="check-proof", by=fixtures.ACTOR,
        note="Check Studio proof", edits_json=json.dumps({"mode": "import_task", **payload}),
        base_release=fixtures._make_release_zip(tmp_path / "releases"),
        installed_digest=fixtures._make_installed_inputs(tmp_path / "inputs"),
        releases_volume=tmp_path / "releases", inputs_volume=tmp_path / "inputs", changes_volume=changes,
        sessions_volume=tmp_path / "sessions", staging_volume=tmp_path / "inbox", code_dir=str(HARBOR_DIR),
    )
    if invalid:
        with pytest.raises(ValueError, match="Studio proof failed revalidation"):
            draft_change.draft_change(**args)
        assert not list(changes.iterdir())
        assert task.is_dir()
    else:
        assert draft_change.draft_change(**args)["proof_status"] == "proven"
        receipts = changes / "check-proof/files/evals/harbor/envs" / fixtures.ENV / "proofs/custom"
        assert json.loads((receipts / "observation.json").read_text())["proof_id"] == "proof-studio"
        assert (receipts / "legacy.json").exists() == batch


def test_reject_incomplete_or_conflicting_controls_even_with_passing_summary(tmp_path, monkeypatch):
    task, item, path, _ = _stage(tmp_path, monkeypatch)
    original = path.read_text()
    for mutate in (
        lambda r: r["proof"]["nop"].pop("missing_observation.detail"),
        lambda r: r["proof"]["nop"].update({"metric.detail": 0}),
        lambda r: r["proof"]["weak"].update({"missing_observation.detail": 1}),
        lambda r: r["proof"]["good"].pop("metric.detail"),
        lambda r: r["proof"]["good"].update(required_failures=1),
        lambda r: r["proof"]["nop"].update(required_failures=2),
        lambda r: r["proof"]["nop"].update(studio_incomplete=1),
        lambda r: r["proof"]["weak"].update(required_failures=0),
        lambda r: r["proof"]["weak"].update(reward=0.5),
        lambda r: r["proof"]["nop"].update(integrity=2),
        lambda r: r["proof"]["nop"].update({"metric.core": 1}),
        lambda r: r["proof"].pop("weak"),
        lambda r: r["metrics"]["metrics"].pop("detail"),
        lambda r: r["metrics"]["metrics"]["detail"].update(tests=["core"]),
        lambda r: r.update(proof_id="unrelated"),
    ):
        report = json.loads(original)
        mutate(report)
        path.write_text(json.dumps(report))
        with pytest.raises(ValueError, match="Studio proof"):
            adopt_benchmark.verify_uploaded_proof_report(
                path.parent, expected_files_manifest=item["files_manifest"], task_dir=task, code_dir=HARBOR_DIR,
            )


def test_two_controls_use_task_manifest_and_ignore_report_paths(tmp_path, monkeypatch):
    task, item, path, report = _stage(tmp_path, monkeypatch, weak=False, implicit=True)
    report.update(task_dir=str(tmp_path / "elsewhere"), code_dir=str(tmp_path / "elsewhere"))
    path.write_text(json.dumps(report))
    args = dict(expected_files_manifest=item["files_manifest"], task_dir=task, code_dir=HARBOR_DIR)
    assert adopt_benchmark.verify_uploaded_proof_report(path.parent, **args) == report
    report["proof"]["weak"] = report["proof"]["nop"]
    path.write_text(json.dumps(report))
    with pytest.raises(ValueError, match="weak control"):
        adopt_benchmark.verify_uploaded_proof_report(path.parent, **args)


@pytest.mark.parametrize("marker", ["missing_observation.detail", "studio_incomplete"])
def test_legacy_task_cannot_claim_studio_markers(tmp_path, marker):
    task, _, _, manifest = fixtures._stage_task(tmp_path, files=fixtures._standard_task_files())
    folder = fixtures._write_passed_proof_report(tmp_path, "proof-legacy", manifest)
    args = dict(expected_files_manifest=manifest, task_dir=task, code_dir=HARBOR_DIR)
    report = adopt_benchmark.verify_uploaded_proof_report(folder, **args)
    report["proof"]["nop"][marker] = 1
    (folder / "report.json").write_text(json.dumps(report))
    with pytest.raises(ValueError, match="trusted Studio verifier pair"):
        adopt_benchmark.verify_uploaded_proof_report(folder, **args)
