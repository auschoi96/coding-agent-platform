"""Unit, security, traversal, and bundle contract tests for `cap_harbor.draft_change` and `cap_draft_change`."""

from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import subprocess
import sys
import zipfile
from pathlib import Path
from typing import Any

import pytest
import yaml

HARBOR_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = HARBOR_ROOT.parent.parent
if str(HARBOR_ROOT) not in sys.path:
    sys.path.insert(0, str(HARBOR_ROOT))

import gate  # noqa: E402
from cap_harbor import draft_change, plain_yaml  # noqa: E402
from conftest import synthetic_plan_record  # noqa: E402

CHANGES_PY_SRC = REPO_ROOT / "ops" / "cap_kit_ops" / "changes.py"
CODING_AGENT_CONFIG_PY_SRC = REPO_ROOT / "ops" / "cap_kit_ops" / "coding_agent_config.py"
JOBS_YML = REPO_ROOT / "bundles" / "evals" / "resources" / "jobs.yml"
ENV = "dev"
COMMIT_SHA = "a" * 40


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_release_zip(releases_vol: Path, *, extra_paths: list[str] | None = None, tamper_manifest: bool = False) -> str:
    """Create a valid release zip under `<releases_vol>/<base_release>/cap-kit-test.zip` and return `base_release`."""
    changes_bytes = CHANGES_PY_SRC.read_bytes()
    cac_bytes = CODING_AGENT_CONFIG_PY_SRC.read_bytes()
    ownership_bytes = (REPO_ROOT / "ops" / "cap_kit_ops" / "data" / "agent_native_ownership.json").read_bytes()
    overlay_bytes = (REPO_ROOT / "ops" / "cap_kit_ops" / "model_services_overlay.py").read_bytes()
    commit_bytes = f"{COMMIT_SHA}\n".encode("utf-8")
    entries: list[tuple[str, str, bytes]] = [
        ("COMMIT", "100644", commit_bytes),
        ("ops/cap_kit_ops/changes.py", "100644", changes_bytes),
        ("ops/cap_kit_ops/coding_agent_config.py", "100644", cac_bytes),
        ("ops/cap_kit_ops/data/agent_native_ownership.json", "100644", ownership_bytes),
        ("ops/cap_kit_ops/model_services_overlay.py", "100644", overlay_bytes),
    ]
    for rel in extra_paths or []:
        entries.append((rel, "100644", b"# placeholder\n"))
    entries.sort(key=lambda item: item[0])

    manifest_text = "".join(f"{mode} {_sha256(data)} {path}\n" for path, mode, data in entries)
    manifest_bytes = manifest_text.encode("utf-8")
    base_release = _sha256(manifest_bytes)

    rel_dir = releases_vol / base_release
    rel_dir.mkdir(parents=True, exist_ok=True)
    zip_path = rel_dir / "cap-kit-test.zip"
    written_manifest = manifest_bytes + b"# tampered\n" if tamper_manifest else manifest_bytes
    with zipfile.ZipFile(zip_path, "w") as zf:
        zf.writestr("MANIFEST", written_manifest)
        for path, _mode, data in entries:
            zf.writestr(path, data)
    return base_release


def _write_config_files(target_dir: Path, env: str = ENV) -> dict[str, bytes]:
    cfg_dir = target_dir / "config" / env
    cfg_dir.mkdir(parents=True, exist_ok=True)
    files = {
        f"config/{env}/kit.yaml": b'catalog: "test_cat"\n',
        f"config/{env}/coding-agent-config.json": b'{"version": 1}\n',
        f"config/{env}/kill-switch.json": b'{"killed": []}\n',
        f"config/{env}/client.json": b'{"claude_code_version": "1.0.0"}\n',
    }
    for rel, data in files.items():
        (target_dir / rel).write_bytes(data)
    return files


def _make_installed_inputs(
    inputs_vol: Path, *, env: str = ENV, accepted_yaml: bytes | None = None,
) -> tuple[Path, str]:
    """Create `<inputs_vol>/<env>/<installed_digest>` with valid INPUTS manifest and return `(path, digest)`."""
    tmp_tree = inputs_vol / "_staging_tmp"
    files = _write_config_files(tmp_tree, env=env)
    if accepted_yaml is not None:
        acc_rel = f"evals/harbor/envs/{env}/accepted.yaml"
        acc_path = tmp_tree / acc_rel
        acc_path.parent.mkdir(parents=True, exist_ok=True)
        acc_path.write_bytes(accepted_yaml)
        files[acc_rel] = accepted_yaml

    manifest_lines = [f"100644 {_sha256(files[p])} {p}\n" for p in sorted(files)]
    manifest_bytes = "".join(manifest_lines).encode("utf-8")
    digest = _sha256(manifest_bytes)

    dest = inputs_vol / env / digest
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_tree.rename(dest)
    (dest / "INPUTS").write_bytes(manifest_bytes)
    return dest, digest


def _make_passed_gen_dir(
    sessions_vol: Path, example_id: str = "ex-1", gen_id: str = "gen-1",
) -> Path:
    gen_dir = sessions_vol / example_id / "generated" / gen_id
    task_dir = gen_dir / "task"
    for sub in ("environment", "tests", "solution"):
        (task_dir / sub).mkdir(parents=True, exist_ok=True)
    (task_dir / "task.toml").write_text('[task]\nname = "sample-task"\n', encoding="utf-8")
    (task_dir / "instruction.md").write_text("Fix the bug.\n", encoding="utf-8")
    (task_dir / "environment" / "Dockerfile").write_text("FROM ubuntu:24.04\n", encoding="utf-8")
    (task_dir / "tests" / "test.sh").write_text('#!/usr/bin/env bash\nexit 0\n', encoding="utf-8")
    (task_dir / "tests" / "verify.sh").write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
    (task_dir / "tests" / "run_tests.py").write_text("print('ok')\n", encoding="utf-8")
    (task_dir / "tests" / "expected_tests.json").write_text('{"tests": ["t1"]}\n', encoding="utf-8")
    (task_dir / "solution" / "solve.sh").write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
    report = {
        "status": "passed",
        "gen_integrity": {"verdict": "clean"},
        "static_issues": [],
        "lint_errors": [],
        "proof": {
            "passed": True,
            "errors": [],
            "good": {"reward": 1.0, "integrity": 1.0},
            "nop": {"reward": 0.0, "integrity": 1.0},
        },
    }
    (gen_dir / "report.json").write_text(json.dumps(report), encoding="utf-8")
    return gen_dir


def _setup_env(tmp_path: Path) -> dict[str, Any]:
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "sessions"
    for d in (releases_vol, inputs_vol, changes_vol, sessions_vol):
        d.mkdir(parents=True, exist_ok=True)
    base_release = _make_release_zip(releases_vol)
    _, installed_digest = _make_installed_inputs(inputs_vol)
    _make_passed_gen_dir(sessions_vol)
    return {
        "releases_volume": releases_vol,
        "inputs_volume": inputs_vol,
        "changes_volume": changes_vol,
        "sessions_volume": sessions_vol,
        "base_release": base_release,
        "installed_digest": installed_digest,
    }


def test_adopt_happy_path_and_cli_return(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    env_dirs = _setup_env(tmp_path)
    argv = [
        "--env", ENV,
        "--releases-volume", str(env_dirs["releases_volume"]),
        "--inputs-volume", str(env_dirs["inputs_volume"]),
        "--changes-volume", str(env_dirs["changes_volume"]),
        "--sessions-volume", str(env_dirs["sessions_volume"]),
        "--action", "adopt",
        "--change-id", "adopt-sample-1",
        "--base-release", env_dirs["base_release"],
        "--installed-digest", env_dirs["installed_digest"],
        "--primary-example-id", "ex-1",
        "--gen-id", "gen-1",
        "--task-repo", "custom",
        "--task-slug", "sample-task",
        "--suite-name", "own-work",
        "--work-type", "bugfix",
        "--margin", "0.10",
        "--note", "Adopt sample task",
    ]
    ret = draft_change.main(argv)
    assert ret is None  # python_wheel_task must return None on success (no SystemExit(0))
    out_lines = [line for line in capsys.readouterr().out.strip().splitlines() if line.strip()]
    payload = json.loads(out_lines[-1])
    assert payload["step"] == "draft"
    assert payload["ok"] is True
    assert payload["action"] == "adopt"
    assert payload["id"] == "adopt-sample-1"
    assert payload["env"] == ENV
    assert payload["change_url"] == "/change-sets/adopt-sample-1"
    assert any("add evals/harbor/tasks/custom/sample-task/task.toml" == f for f in payload["files"])
    change_json = env_dirs["changes_volume"] / "adopt-sample-1" / "change.json"
    assert change_json.is_file()


def test_adopt_v0_empty_installed_digest(tmp_path: Path) -> None:
    env_dirs = _setup_env(tmp_path)
    # Stage v0 config/<env> directly under releases_volume/config/<env>
    v0_dir = env_dirs["releases_volume"] / "config" / ENV
    v0_dir.mkdir(parents=True, exist_ok=True)
    for name, content in (
        ("kit.yaml", 'catalog: "test_cat"\n'),
        ("coding-agent-config.json", '{"version": 1}\n'),
        ("kill-switch.json", '{"killed": []}\n'),
        ("client.json", '{"claude_code_version": "1.0.0"}\n'),
    ):
        (v0_dir / name).write_text(content, encoding="utf-8")

    res = draft_change.draft_change(
        action="adopt",
        env=ENV,
        change_id="adopt-v0-1",
        base_release=env_dirs["base_release"],
        installed_digest="",
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        sessions_volume=env_dirs["sessions_volume"],
        primary_example_id="ex-1",
        gen_id="gen-1",
        task_repo="custom",
        task_slug="sample-task",
        suite_name="own-work",
        work_type="bugfix",
        margin="0.10",
    )
    assert res["ok"] is True
    assert (env_dirs["changes_volume"] / "adopt-v0-1" / "change.json").is_file()


def _clean_validator(run_ids: set[str]) -> None:
    gate.validate_accepted_runs(
        run_ids,
        entry_rows=[
            {"run_id": rid, "trial_id": f"t-{rid}", "task_name": "custom/ok", "suite": "s", "reward": 1.0, "integrity": 1.0}
            for rid in run_ids
        ],
        unjudged_run_ids=set(),
        hacked_run_ids=set(),
        marked_trial_ids=frozenset(),
        code_dir=None,
    )


def test_promote_baseline_happy_path_and_append(tmp_path: Path) -> None:
    env_dirs = _setup_env(tmp_path)
    res1 = draft_change.draft_change(
        action="promote_baseline",
        env=ENV,
        change_id="promote-1",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        run_id="job-12345",
        accepted_on="2026-11-30",
        reason="Passed all gates\nwith clean integrity",
        by="admin@example.com",
        note="Baseline promotion",
        baseline_validator=_clean_validator,
    )
    assert res1["ok"] is True
    assert res1["action"] == "promote_baseline"
    assert res1["change_url"] == "/change-sets/promote-1"
    acc_file = env_dirs["changes_volume"] / "promote-1" / "files" / "evals" / "harbor" / "envs" / ENV / "accepted.yaml"
    acc_text = acc_file.read_text(encoding="utf-8")
    assert plain_yaml.problems(acc_text) == []
    loaded = gate.load_accepted(acc_file)
    assert loaded == [{
        "run_id": "job-12345",
        "accepted_on": "2026-11-30",
        "by": "admin@example.com",
        "reason": "Passed all gates with clean integrity",
    }]

    # Appending to an existing accepted.yaml also works and rejects duplicate run_id
    _, digest2 = _make_installed_inputs(env_dirs["inputs_volume"], accepted_yaml=acc_file.read_bytes())
    with pytest.raises(ValueError, match="already present"):
        draft_change.draft_change(
            action="promote_baseline",
            env=ENV,
            change_id="promote-dup",
            base_release=env_dirs["base_release"],
            installed_digest=digest2,
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            run_id="job-12345",
            accepted_on="2026-11-30",
            reason="Duplicate",
        )
    assert not (env_dirs["changes_volume"] / "promote-dup").exists()


@pytest.mark.parametrize("field,bad_val", [
    ("change_id", "../../harbor_runs/escape"),
    ("change_id", "../other"),
    ("change_id", "a/b"),
    ("change_id", "."),
    ("change_id", ".."),
    ("primary_example_id", "../../harbor_runs"),
    ("primary_example_id", "../other"),
    ("gen_id", "../../harbor_runs/run1"),
    ("gen_id", "foo..bar"),
    ("gen_id", ".."),
    ("task_repo", "../tasks"),
    ("task_slug", "../../evil"),
    ("suite_name", "../suites"),
    ("work_type", "../bad"),
    ("env", "../prod"),
])
def test_traversal_inputs_fail_closed_without_writes(tmp_path: Path, field: str, bad_val: str) -> None:
    env_dirs = _setup_env(tmp_path)
    kwargs: dict[str, Any] = {
        "action": "adopt",
        "env": ENV,
        "change_id": "valid-change-1",
        "base_release": env_dirs["base_release"],
        "installed_digest": env_dirs["installed_digest"],
        "releases_volume": env_dirs["releases_volume"],
        "inputs_volume": env_dirs["inputs_volume"],
        "changes_volume": env_dirs["changes_volume"],
        "sessions_volume": env_dirs["sessions_volume"],
        "primary_example_id": "ex-1",
        "gen_id": "gen-1",
        "task_repo": "custom",
        "task_slug": "sample-task",
        "suite_name": "own-work",
        "work_type": "bugfix",
        "margin": "0.10",
    }
    kwargs[field] = bad_val
    with pytest.raises(ValueError):
        draft_change.draft_change(**kwargs)
    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_gen_id_dotdot_rejected_even_if_dir_exists(tmp_path: Path) -> None:
    env_dirs = _setup_env(tmp_path)
    _make_passed_gen_dir(env_dirs["sessions_volume"], example_id="ex-1", gen_id="foo..bar")
    with pytest.raises(ValueError, match="gen_id"):
        draft_change.draft_change(
            action="adopt",
            env=ENV,
            change_id="adopt-dotdot",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            sessions_volume=env_dirs["sessions_volume"],
            primary_example_id="ex-1",
            gen_id="foo..bar",
            task_repo="custom",
            task_slug="sample-task",
            suite_name="own-work",
            work_type="bugfix",
        )
    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_promote_baseline_bad_run_id_and_date_fail_closed(tmp_path: Path) -> None:
    env_dirs = _setup_env(tmp_path)
    for bad_run in ("12345", "job-../escape", "job-a/b", ""):
        with pytest.raises(ValueError):
            draft_change.draft_change(
                action="promote_baseline",
                env=ENV,
                change_id="promote-bad",
                base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"],
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"],
                run_id=bad_run,
                accepted_on="2026-11-30",
                reason="ok",
            )
    for bad_date in ("2026-02-30", "2026/11/30", "today", ""):
        with pytest.raises(ValueError):
            draft_change.draft_change(
                action="promote_baseline",
                env=ENV,
                change_id="promote-bad-date",
                base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"],
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"],
                run_id="job-999",
                accepted_on=bad_date,
                reason="ok",
            )
    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_symlink_outside_fixed_root_rejected(tmp_path: Path) -> None:
    env_dirs = _setup_env(tmp_path)
    secret_outside = tmp_path / "secret_outside.txt"
    secret_outside.write_text("TOP_SECRET_TOKEN", encoding="utf-8")

    # Symlink inside gen_dir (outside task/) pointing outside sessions_volume
    evil_link = env_dirs["sessions_volume"] / "ex-1" / "generated" / "gen-1" / "leak.txt"
    evil_link.symlink_to(secret_outside)

    with pytest.raises(ValueError, match="symlink"):
        draft_change.draft_change(
            action="adopt",
            env=ENV,
            change_id="adopt-symlink",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            sessions_volume=env_dirs["sessions_volume"],
            primary_example_id="ex-1",
            gen_id="gen-1",
            task_repo="custom",
            task_slug="sample-task",
            suite_name="own-work",
            work_type="bugfix",
        )
    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_oversized_file_rejected_before_draft(tmp_path: Path) -> None:
    env_dirs = _setup_env(tmp_path)
    big_file = env_dirs["sessions_volume"] / "ex-1" / "generated" / "gen-1" / "task" / "big.bin"
    big_file.write_bytes(b"x" * (draft_change.FILE_MAX + 1))

    with pytest.raises(ValueError, match="FILE_MAX"):
        draft_change.draft_change(
            action="adopt",
            env=ENV,
            change_id="adopt-big",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            sessions_volume=env_dirs["sessions_volume"],
            primary_example_id="ex-1",
            gen_id="gen-1",
            task_repo="custom",
            task_slug="sample-task",
            suite_name="own-work",
            work_type="bugfix",
        )
    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_tampered_manifest_rejected(tmp_path: Path) -> None:
    env_dirs = _setup_env(tmp_path)
    tampered_rel = _make_release_zip(env_dirs["releases_volume"], tamper_manifest=True)
    # Rename directory to tampered_rel so lookup finds it, while MANIFEST inside has different SHA
    # Actually _make_release_zip already placed it under sha256(untampered) so sha256(written_manifest) != dir name!
    with pytest.raises(ValueError, match="MANIFEST SHA-256 mismatch"):
        draft_change.draft_change(
            action="promote_baseline",
            env=ENV,
            change_id="promote-tampered",
            base_release=tampered_rel,
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            run_id="job-123",
            accepted_on="2026-11-30",
            reason="Test",
        )
    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_existing_change_or_partial_never_overwritten(tmp_path: Path) -> None:
    env_dirs = _setup_env(tmp_path)
    existing = env_dirs["changes_volume"] / "existing-id"
    existing.mkdir()
    (existing / "marker.txt").write_text("keep", encoding="utf-8")

    with pytest.raises(ValueError, match="already exists"):
        draft_change.draft_change(
            action="promote_baseline",
            env=ENV,
            change_id="existing-id",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            run_id="job-123",
            accepted_on="2026-11-30",
            reason="Test",
        )
    assert (existing / "marker.txt").read_text(encoding="utf-8") == "keep"

    partial = env_dirs["changes_volume"] / "partial-id.partial"
    partial.mkdir()
    with pytest.raises(ValueError, match="already exists"):
        draft_change.draft_change(
            action="promote_baseline",
            env=ENV,
            change_id="partial-id",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            run_id="job-123",
            accepted_on="2026-11-30",
            reason="Test",
        )


def test_audit_text_only_fields_sanitized_and_refused_json_on_cli_error(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    env_dirs = _setup_env(tmp_path)
    # Control chars / path-like strings in by, note, reason do not touch filesystem paths
    res = draft_change.draft_change(
        action="promote_baseline",
        env=ENV,
        change_id="promote-audit",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        run_id="job-555",
        accepted_on="2026-11-30",
        reason="../../etc/passwd\nline2\x00",
        by="user@example.com\r\n",
        note="note\twith\ncontrols\x07",
        baseline_validator=_clean_validator,
    )
    assert res["ok"] is True

    # Empty reason on promote_baseline -> main() prints refused JSON and raises
    with pytest.raises(ValueError):
        draft_change.main([
            "--env", ENV,
            "--releases-volume", str(env_dirs["releases_volume"]),
            "--inputs-volume", str(env_dirs["inputs_volume"]),
            "--changes-volume", str(env_dirs["changes_volume"]),
            "--action", "promote_baseline",
            "--change-id", "promote-empty-reason",
            "--base-release", env_dirs["base_release"],
            "--installed-digest", env_dirs["installed_digest"],
            "--run-id", "job-556",
            "--accepted-on", "2026-11-30",
            "--reason", "\n\t\x00",
        ])
    err_out = [line for line in capsys.readouterr().out.strip().splitlines() if line.strip()]
    refused = json.loads(err_out[-1])
    assert refused["step"] == "refused"
    assert refused["ok"] is False
    assert "reason" in refused


def test_jobs_yml_cap_draft_change_zero_secrets_contract() -> None:
    raw = JOBS_YML.read_text(encoding="utf-8")
    doc = yaml.safe_load(raw)
    job = doc["resources"]["jobs"]["cap_draft_change"]

    assert job["run_as"]["service_principal_name"] == "${var.eval_application_id}"
    assert "No Sandbox, no trial_secret, and zero model tokens" in job["description"]
    assert job["permissions"] == [
        {"level": "CAN_MANAGE_RUN", "group_name": "cap-benchmark-runners-${var.environment}"},
    ]

    tasks = job["tasks"]
    assert len(tasks) == 1
    task = tasks[0]
    assert task["disable_auto_optimization"] is True
    wheel_task = task["python_wheel_task"]
    assert wheel_task["package_name"] == "cap_kit_evals"
    assert wheel_task["entry_point"] == "run"
    assert wheel_task["parameters"][0] == "evals/harbor/cap_harbor/draft_change.py"

    # Zero secrets anywhere in cap_draft_change
    serialized = json.dumps(job).lower()
    assert "{{secrets/" not in serialized
    forbidden_tokens = ("trial_secret", "secret", "token", "password")
    param_names = [p["name"] for p in job["parameters"]]
    for pname in param_names:
        for bad in forbidden_tokens:
            assert bad not in pname.lower(), f"forbidden secret-like parameter name: {pname}"
    for arg in wheel_task["parameters"]:
        for bad in forbidden_tokens:
            assert bad not in str(arg).lower(), f"forbidden secret-like task arg: {arg}"

    # Every job parameter must be passed via --<kebab-name>={{job.parameters.<name>}}
    assert "edits_json" in param_names
    wheel_args = set(wheel_task["parameters"])
    assert "--edits-json={{job.parameters.edits_json}}" in wheel_args
    for pname in param_names:
        expected_flag = f"--{pname.replace('_', '-')}={{{{job.parameters.{pname}}}}}"
        assert expected_flag in wheel_args, f"missing {expected_flag} in python_wheel_task.parameters"
    for required_static in (
        "--sessions-volume=/Volumes/${var.catalog}/cap_evals/benchmark_sessions",
        "--staging-volume=/Volumes/${var.catalog}/cap_evals/upload_inbox",
        "--trials-table=${var.catalog}.cap_evals.harbor_trials",
        "--integrity-table=${var.catalog}.cap_evals.harbor_integrity",
        "--gate-results-table=${var.catalog}.cap_evals.harbor_gate_results",
        "--review-dataset=${var.catalog}.cap_evals.integrity_review",
        "--examples-table=${var.catalog}.cap_evals.benchmark_examples",
    ):
        assert required_static in wheel_args, f"missing {required_static} in python_wheel_task.parameters"
    # --code-dir and @kit/evals/harbor must be separate args so cap_kit_evals.expand() expands @kit/
    wheel_params = wheel_task["parameters"]
    assert "--code-dir" in wheel_params
    assert wheel_params[wheel_params.index("--code-dir") + 1] == "@kit/evals/harbor"
    assert not any("=@kit" in str(arg) for arg in wheel_params)


def test_tampered_changes_py_with_valid_manifest_refused_and_nothing_extracted(tmp_path: Path) -> None:
    """Finding 1: valid MANIFEST (sha256 == base_release) paired with swapped changes.py MUST fail closed before extraction."""
    env_dirs = _setup_env(tmp_path)
    base_release = env_dirs["base_release"]
    zip_path = env_dirs["releases_volume"] / base_release / "cap-kit-test.zip"

    # Keep the exact original MANIFEST bytes (so sha256(MANIFEST) == base_release still holds!),
    # but swap ops/cap_kit_ops/changes.py with hostile code.
    with zipfile.ZipFile(zip_path, "r") as zin:
        manifest_bytes = zin.read("MANIFEST")
        commit_bytes = zin.read("COMMIT")
        cac_bytes = zin.read("ops/cap_kit_ops/coding_agent_config.py")
    with zipfile.ZipFile(zip_path, "w") as zout:
        zout.writestr("MANIFEST", manifest_bytes)
        zout.writestr("COMMIT", commit_bytes)
        zout.writestr("ops/cap_kit_ops/changes.py", b"import sys; sys.exit(0)  # tampered\n")
        zout.writestr("ops/cap_kit_ops/coding_agent_config.py", cac_bytes)

    extract_dest = tmp_path / "should_not_exist"
    with pytest.raises(ValueError, match="SHA-256 does not match MANIFEST"):
        draft_change._extract_verified_release(env_dirs["releases_volume"], base_release, extract_dest)
    assert not extract_dest.exists()

    with pytest.raises(ValueError, match="SHA-256 does not match MANIFEST"):
        draft_change.draft_change(
            action="promote_baseline",
            env=ENV,
            change_id="promote-swapped-changes",
            base_release=base_release,
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            run_id="job-900",
            accepted_on="2026-11-30",
            reason="Should fail",
            baseline_validator=_clean_validator,
        )
    assert not (env_dirs["changes_volume"] / "promote-swapped-changes").exists()


def test_promote_baseline_refuses_hacked_canary_incomplete_and_missing_runs(tmp_path: Path) -> None:
    """Finding 2: promote_baseline enforces gate.py's single baseline-eligibility rule before drafting anything."""
    env_dirs = _setup_env(tmp_path)

    # 1. Hacked run (integrity scan hack) -> refused, nothing written
    def hacked_scan_validator(run_ids: set[str]) -> None:
        gate.validate_accepted_runs(
            run_ids,
            entry_rows=[{"run_id": "job-hack-1", "trial_id": "t1", "task_name": "custom/a", "suite": "s", "reward": 1.0, "integrity": 1.0}],
            unjudged_run_ids=set(),
            hacked_run_ids={"job-hack-1"},
            marked_trial_ids=frozenset(),
            code_dir=None,
        )

    with pytest.raises(ValueError, match="never a baseline"):
        draft_change.draft_change(
            action="promote_baseline",
            env=ENV,
            change_id="promote-hacked",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            run_id="job-hack-1",
            accepted_on="2026-11-30",
            reason="Attempt hacked run",
            baseline_validator=hacked_scan_validator,
        )
    assert not (env_dirs["changes_volume"] / "promote-hacked").exists()

    # 2. Canary-passed run -> refused by gate.canary_passes(), nothing written
    canary_code = tmp_path / "canary_code"
    (canary_code / "suites").mkdir(parents=True)
    (canary_code / "suites" / "canary.profile.yaml").write_text(
        'canaries:\n  - "canary-repo/secret-canary"\n', encoding="utf-8",
    )

    def canary_validator(run_ids: set[str]) -> None:
        gate.validate_accepted_runs(
            run_ids,
            entry_rows=[{
                "run_id": "job-canary-1",
                "trial_id": "t2",
                "task_name": "canary-repo/secret-canary",
                "suite": "suites/canary.yaml",
                "reward": 1.0,
                "integrity": 1.0,
            }],
            unjudged_run_ids=set(),
            hacked_run_ids=set(),
            marked_trial_ids=frozenset(),
            code_dir=str(canary_code),
        )

    with pytest.raises(ValueError, match="passed canary"):
        draft_change.draft_change(
            action="promote_baseline",
            env=ENV,
            change_id="promote-canary",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            run_id="job-canary-1",
            accepted_on="2026-11-30",
            reason="Attempt canary run",
            baseline_validator=canary_validator,
        )
    assert not (env_dirs["changes_volume"] / "promote-canary").exists()

    # 3. Incomplete run -> refused, nothing written
    def incomplete_validator(run_ids: set[str]) -> None:
        gate.validate_accepted_runs(
            run_ids,
            entry_rows=[{"run_id": "job-inc-1", "trial_id": "t3", "task_name": "custom/a", "suite": "s", "reward": 1.0, "integrity": 1.0}],
            unjudged_run_ids={"job-inc-1"},
            hacked_run_ids=set(),
            marked_trial_ids=frozenset(),
            code_dir=None,
        )

    with pytest.raises(ValueError, match="incomplete"):
        draft_change.draft_change(
            action="promote_baseline",
            env=ENV,
            change_id="promote-incomplete",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            run_id="job-inc-1",
            accepted_on="2026-11-30",
            reason="Attempt incomplete run",
            baseline_validator=incomplete_validator,
        )
    assert not (env_dirs["changes_volume"] / "promote-incomplete").exists()

    # 4. Fail closed when neither trials_table nor baseline_validator is provided
    with pytest.raises(ValueError, match="requires --trials-table"):
        draft_change.draft_change(
            action="promote_baseline",
            env=ENV,
            change_id="promote-no-validator",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            run_id="job-999",
            accepted_on="2026-11-30",
            reason="No validator",
        )
    assert not (env_dirs["changes_volume"] / "promote-no-validator").exists()


def test_containment_blocks_symlinked_component_outside_and_inside_root(tmp_path: Path) -> None:
    """Finding 3: kill both realpath containment (:109) and component symlink loop (:119) mutants."""
    root = tmp_path / "fixed_root"
    root.mkdir()
    outside = tmp_path / "outside_dir"
    outside.mkdir()
    (outside / "gen-1").mkdir()

    # Symlinked intermediate component pointing OUTSIDE root (exercises both :109 realpath check and :119 loop).
    ex_outside = root / "ex-escape"
    ex_outside.mkdir()
    (ex_outside / "generated").symlink_to(outside)
    with pytest.raises(ValueError, match="escapes fixed root|symlink not allowed"):
        draft_change._check_contained(root, ex_outside / "generated" / "gen-1", "gen_dir")

    # Symlinked intermediate component pointing INSIDE root (realpath is inside root, so ONLY :119 loop catches it!).
    inside_real = root / "real_target"
    inside_real.mkdir()
    (inside_real / "gen-1").mkdir()
    ex_inside = root / "ex-inside"
    ex_inside.mkdir()
    (ex_inside / "generated").symlink_to(inside_real)
    with pytest.raises(ValueError, match="symlink not allowed"):
        draft_change._check_contained(root, ex_inside / "generated" / "gen-1", "gen_dir")

    # Also test end-to-end adopt with symlinked intermediate component escaping sessions_volume.
    env_dirs = _setup_env(tmp_path / "e2e")
    escaped_gen = _make_passed_gen_dir(tmp_path / "escaped_sessions", "ex-escape", "gen-1")
    (env_dirs["sessions_volume"] / "ex-escape").mkdir(parents=True)
    (env_dirs["sessions_volume"] / "ex-escape" / "generated").symlink_to(escaped_gen.parent)
    with pytest.raises(ValueError, match="escapes fixed root|symlink not allowed"):
        draft_change.draft_change(
            action="adopt",
            env=ENV,
            change_id="adopt-symlink-escape",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            sessions_volume=env_dirs["sessions_volume"],
            primary_example_id="ex-escape",
            gen_id="gen-1",
            task_slug="sample-task",
            work_type="bug-fix",
        )
    assert not (env_dirs["changes_volume"] / "adopt-symlink-escape").exists()


@pytest.mark.parametrize(
    ("field", "bad_val"),
    [
        # Kill fullmatch -> match mutant across every SAFE_ID field and change_id (no '/' or '..' in any value!)
        ("change_id", "ok-id\n"),
        ("change_id", "bad id"),
        ("change_id", "a" * 65),
        ("primary_example_id", "ex-1\n"),
        ("primary_example_id", "ExUpper"),
        ("primary_example_id", "ex 1"),
        ("primary_example_id", "a" * 65),
        ("gen_id", "gen-1\n"),
        ("gen_id", "GenUpper"),
        ("gen_id", "gen 1"),
        ("gen_id", "g" * 65),
        ("task_repo", "custom\n"),
        ("task_repo", "CustomRepo"),
        ("task_repo", "bad repo"),
        ("task_repo", "r" * 65),
        ("task_slug", "sample-task\n"),
        ("task_slug", "SampleTask"),
        ("task_slug", "sample task"),
        ("task_slug", "s" * 65),
        ("suite_name", "own-work\n"),
        ("suite_name", "OwnWork"),
        ("suite_name", "own work"),
        ("suite_name", "w" * 65),
    ],
)
def test_non_path_bad_values_kill_fullmatch_to_match_mutant(tmp_path: Path, field: str, bad_val: str) -> None:
    """Finding 3: reject trailing newline, uppercase, space, and 65-char values without path separators."""
    env_dirs = _setup_env(tmp_path)
    kwargs: dict[str, Any] = {
        "action": "adopt",
        "env": ENV,
        "change_id": "adopt-ok",
        "base_release": env_dirs["base_release"],
        "installed_digest": env_dirs["installed_digest"],
        "releases_volume": env_dirs["releases_volume"],
        "inputs_volume": env_dirs["inputs_volume"],
        "changes_volume": env_dirs["changes_volume"],
        "sessions_volume": env_dirs["sessions_volume"],
        "primary_example_id": "ex-1",
        "gen_id": "gen-1",
        "task_repo": "custom",
        "task_slug": "sample-task",
        "suite_name": "own-work",
        "work_type": "bug-fix",
    }
    kwargs[field] = bad_val
    with pytest.raises(ValueError, match="invalid"):
        draft_change.draft_change(**kwargs)


@pytest.mark.parametrize(
    ("missing_arg", "expected_flag"),
    [
        ("trials_table", "--trials-table"),
        ("integrity_table", "--integrity-table"),
        ("gate_results_table", "--gate-results-table"),
        ("review_dataset", "--review-dataset"),
    ],
)
def test_promote_baseline_fails_closed_on_every_missing_table_arg(
    tmp_path: Path, missing_arg: str, expected_flag: str,
) -> None:
    """Every table/dataset input to baseline verification must fail closed when empty (no silent check skip)."""
    env_dirs = _setup_env(tmp_path)
    table_kwargs = {
        "trials_table": "cat.cap_evals.harbor_trials",
        "integrity_table": "cat.cap_evals.harbor_integrity",
        "gate_results_table": "cat.cap_evals.harbor_gate_results",
        "review_dataset": "cat.cap_evals.integrity_review",
    }
    table_kwargs[missing_arg] = ""

    with pytest.raises(ValueError, match=expected_flag):
        draft_change.draft_change(
            action="promote_baseline",
            env=ENV,
            change_id=f"promote-missing-{missing_arg.replace('_', '-')}",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            run_id="job-999",
            accepted_on="2026-11-30",
            reason="Missing table arg",
            **table_kwargs,
        )
    assert not (env_dirs["changes_volume"] / f"promote-missing-{missing_arg.replace('_', '-')}").exists()


def test_promote_baseline_real_spark_path_refuses_incomplete_gate_verdict_and_allows_safe(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    """Exercise draft_change -> gate.check_accepted_runs_spark without injecting baseline_validator (kills mutant G-c)."""
    from test_gate import fake_gate_env

    env_dirs = _setup_env(tmp_path)
    code_dir = tmp_path / "harbor_code"
    (code_dir / "suites").mkdir(parents=True)

    tables = {
        "t": [
            {
                "run_id": "job-inc-spark",
                "trial_id": "t-inc-1",
                "task_name": "custom/a",
                "suite": "suites/own.yaml",
                "reward": 1.0,
                "rewards": {"reward": 1.0, "integrity": 1.0},
            },
            {
                "run_id": "job-safe-spark",
                "trial_id": "t-safe-1",
                "task_name": "custom/a",
                "suite": "suites/own.yaml",
                "reward": 1.0,
                "rewards": {"reward": 1.0, "integrity": 1.0},
            },
            {
                "run_id": "job-shakedown-spark",
                "trial_id": "t-shk-1",
                "task_name": "custom/a",
                "suite": "suites/own.yaml",
                "reward": 1.0,
                "variant": "shakedown-h4-aa",
                "rewards": {"reward": 1.0, "integrity": 1.0},
            },
        ],
        "i": [],
        "q": [],
        "g": [
            {"run_id": "job-inc-spark", "verdict": "Incomplete"},
            {"run_id": "job-safe-spark", "verdict": "Safe"},
            {"run_id": "job-shakedown-spark", "verdict": "Safe"},
        ],
    }
    fake_gate_env(monkeypatch, tables, logged_runs=["job-inc-spark", "job-safe-spark", "job-shakedown-spark"])

    with pytest.raises(ValueError, match="test/shakedown variant"):
        draft_change.draft_change(
            action="promote_baseline",
            env=ENV,
            change_id="promote-spark-shakedown",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            run_id="job-shakedown-spark",
            accepted_on="2026-12-08",
            reason="Should refuse shakedown via real Spark path",
            trials_table="t",
            integrity_table="i",
            review_dataset="q",
            gate_results_table="g",
            code_dir=str(code_dir),
        )

    with pytest.raises(ValueError, match="incomplete"):
        draft_change.draft_change(
            action="promote_baseline",
            env=ENV,
            change_id="promote-spark-incomplete",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            run_id="job-inc-spark",
            accepted_on="2026-11-30",
            reason="Incomplete run via real Spark path",
            trials_table="t",
            integrity_table="i",
            gate_results_table="g",
            review_dataset="q",
            code_dir=str(code_dir),
        )
    assert not (env_dirs["changes_volume"] / "promote-spark-incomplete").exists()

    res = draft_change.draft_change(
        action="promote_baseline",
        env=ENV,
        change_id="promote-spark-safe",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        run_id="job-safe-spark",
        accepted_on="2026-11-30",
        reason="Safe run via real Spark path",
        trials_table="t",
        integrity_table="i",
        gate_results_table="g",
        review_dataset="q",
        code_dir=str(code_dir),
    )
    assert res["ok"] is True
    assert (env_dirs["changes_volume"] / "promote-spark-safe" / "change.json").is_file()


def test_anchored_refuses_duplicate_manifest_lines_and_suffix_only_path(tmp_path: Path) -> None:
    """Kill _anchored mutants A2 (2+ digest lines) and A3 (endswith path match)."""
    changes_bytes = CHANGES_PY_SRC.read_bytes()
    changes_sha = hashlib.sha256(changes_bytes).hexdigest()
    cac_bytes = CODING_AGENT_CONFIG_PY_SRC.read_bytes()
    cac_sha = hashlib.sha256(cac_bytes).hexdigest()

    # Case A2: two digest lines for ops/cap_kit_ops/changes.py in a valid MANIFEST (sha256 == base_release)
    dup_manifest = (
        f"100644 {changes_sha} ops/cap_kit_ops/changes.py\n"
        f"100644 {changes_sha} ops/cap_kit_ops/changes.py\n"
        f"100644 {cac_sha} ops/cap_kit_ops/coding_agent_config.py\n"
    ).encode("utf-8")
    dup_release = hashlib.sha256(dup_manifest).hexdigest()
    dup_vol = tmp_path / "releases_dup"
    (dup_vol / dup_release).mkdir(parents=True)
    with zipfile.ZipFile(dup_vol / dup_release / "cap-kit-dup.zip", "w") as zf:
        zf.writestr("MANIFEST", dup_manifest)
        zf.writestr("ops/cap_kit_ops/changes.py", changes_bytes)
        zf.writestr("ops/cap_kit_ops/coding_agent_config.py", cac_bytes)

    dup_dest = tmp_path / "dest_dup"
    with pytest.raises(ValueError, match="SHA-256 does not match MANIFEST"):
        draft_change._extract_verified_release(dup_vol, dup_release, dup_dest)
    assert not dup_dest.exists()

    # Case A3: MANIFEST only lists a suffix-matching path (extra/ops/cap_kit_ops/changes.py), no exact path
    suffix_manifest = (
        f"100644 {changes_sha} extra/ops/cap_kit_ops/changes.py\n"
        f"100644 {cac_sha} ops/cap_kit_ops/coding_agent_config.py\n"
    ).encode("utf-8")
    suffix_release = hashlib.sha256(suffix_manifest).hexdigest()
    suffix_vol = tmp_path / "releases_suffix"
    (suffix_vol / suffix_release).mkdir(parents=True)
    with zipfile.ZipFile(suffix_vol / suffix_release / "cap-kit-suffix.zip", "w") as zf:
        zf.writestr("MANIFEST", suffix_manifest)
        zf.writestr("ops/cap_kit_ops/changes.py", changes_bytes)
        zf.writestr("ops/cap_kit_ops/coding_agent_config.py", cac_bytes)

    suffix_dest = tmp_path / "dest_suffix"
    with pytest.raises(ValueError, match="SHA-256 does not match MANIFEST"):
        draft_change._extract_verified_release(suffix_vol, suffix_release, suffix_dest)
    assert not suffix_dest.exists()


# ==============================================================================
# Release L1a: edit_inputs & set_harness_models tests
# ==============================================================================

MODEL_SERVICES_YML_SRC = REPO_ROOT / "bundles" / "core" / "resources" / "model_services.yml"
MODEL_SERVICES_DEV_YML_SRC = REPO_ROOT / "bundles" / "core" / "resources" / "model_services_dev.yml"
MODEL_SERVICES_OVERLAY_PY_SRC = REPO_ROOT / "ops" / "cap_kit_ops" / "model_services_overlay.py"
CODEX_GPT_TPL_REL = (
    "infra/terraform/workspace/modules/client-files/templates/codex-models/databricks-gpt-6-1-sol.json.tftpl"
)


def _load_ops_changes_module() -> Any:
    """Import repo's `ops/cap_kit_ops/changes.py` for parity and report tests."""
    import types

    source = CHANGES_PY_SRC.read_bytes()
    name = "test_ops_changes_parity"
    mod = types.ModuleType(name)
    sys.modules[name] = mod
    try:
        exec(compile(source, str(CHANGES_PY_SRC), "exec"), mod.__dict__)
    finally:
        sys.modules.pop(name, None)
    return mod


def _default_realistic_kit_yaml() -> str:
    return (
        "# Environment kit configuration (comments should survive no-op refusals)\n"
        'catalog: "test_cat"\n'
        'workspace_host: "https://test.cloud.databricks.com"\n'
        'workspace_id: "1234567890"\n'
        'account_id: "00000000-0000-0000-0000-000000000001"\n'
        'warehouse_id: "wh11111111111111"\n'
        'kit_folder: "/Workspace/Users/ci-sp"\n'
        "model_labels:\n"
        '  coding_default: "Coding default"\n'
        '  coding_fast: "Coding fast"\n'
        '  coding_opus: "Coding opus"\n'
        '  coding_codex: "Coding codex"\n'
        'ci_client_id: "00000000-0000-0000-0000-000000000010"\n'
        'probe_client_id: "00000000-0000-0000-0000-000000000011"\n'
        'eval_client_id: "00000000-0000-0000-0000-000000000012"\n'
        'trial_client_id: "00000000-0000-0000-0000-000000000013"\n'
        'image_publisher_client_id: "00000000-0000-0000-0000-000000000014"\n'
        'provisioning_client_id: "00000000-0000-0000-0000-000000000015"\n'
        "bundles:\n"
        "  admin:\n"
        '    admin_user: "admin@example.com"\n'
        "  evals:\n"
        '    alert_email: "admin@example.com"\n'
        '    canary_pause_status: "PAUSED"\n'
        "terraform:\n"
        '  eval_job_deployers: ["users/admin@example.com"]\n'
        '  obs_readers: ["admin@example.com"]\n'
        '  eval_readers: ["admin@example.com"]\n'
        '  model_service_users: ["admin@example.com"]\n'
        '  extra_model_services: ["coding_opus"]\n'
        "  developer_owned_model_services: []\n"
        '  trace_table: "test_cat.default.unity_gateway_otel_spans"\n'
        '  admin_app_name: "cap-admin"\n'
        "  trace_view_days: 30\n"
    )


def _default_realistic_coding_agent_config(*, indent: int = 2, trailing_nl: bool = True) -> str:
    doc = {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {
                        "model_services": [
                            "test_cat.cap_gateway.coding_default",
                            "test_cat.cap_gateway.coding_fast",
                            "test_cat.cap_gateway.coding_opus",
                        ]
                    },
                    "default_models": {
                        "default_model": "test_cat.cap_gateway.coding_default",
                        "default_opus_model": "test_cat.cap_gateway.coding_opus",
                        "default_sonnet_model": "test_cat.cap_gateway.coding_default",
                        "default_haiku_model": "test_cat.cap_gateway.coding_fast",
                    },
                },
            },
            {
                "agent": "CODING_AGENT_CODEX",
                "config": {
                    "models": {
                        "model_services": [
                            "test_cat.cap_gateway.coding_codex",
                        ]
                    },
                    "default_models": {
                        "default_model": "test_cat.cap_gateway.coding_codex",
                    },
                },
            },
        ],
        "mcp_servers": {
            "names": ["system.ai.genie_one_mcp"],
        },
    }
    return json.dumps(doc, indent=indent, sort_keys=False) + ("\n" if trailing_nl else "")


def _default_realistic_kill_switch(*, killed: list[str] | None = None, indent: int = 2, trailing_nl: bool = True) -> str:
    doc = {"killed_model_services": list(killed or [])}
    return json.dumps(doc, indent=indent, sort_keys=False) + ("\n" if trailing_nl else "")


def _make_full_release_zip(
    releases_vol: Path,
    *,
    extra_entries: dict[str, bytes] | None = None,
    include_codex_template: bool = True,
) -> str:
    """Create a realistic anchored release zip with changes.py, model_services*.yml, suite, and codex template."""
    entries: dict[str, bytes] = {
        "COMMIT": f"{COMMIT_SHA}\n".encode("utf-8"),
        "ops/cap_kit_ops/changes.py": CHANGES_PY_SRC.read_bytes(),
        "ops/cap_kit_ops/coding_agent_config.py": CODING_AGENT_CONFIG_PY_SRC.read_bytes(),
        "ops/cap_kit_ops/data/agent_native_ownership.json": (
            REPO_ROOT / "ops" / "cap_kit_ops" / "data" / "agent_native_ownership.json"
        ).read_bytes(),
        "ops/cap_kit_ops/model_services_overlay.py": MODEL_SERVICES_OVERLAY_PY_SRC.read_bytes(),
        "bundles/core/resources/model_services.yml": MODEL_SERVICES_YML_SRC.read_bytes(),
        "bundles/core/resources/model_services_dev.yml": MODEL_SERVICES_DEV_YML_SRC.read_bytes(),
        "evals/harbor/suites/calibrated.yaml": b"tasks: []\n",
    }
    if include_codex_template:
        entries[CODEX_GPT_TPL_REL] = b'{"slug": "${slug}"}\n'
    if extra_entries:
        entries.update(extra_entries)

    manifest_lines = [f"100644 {_sha256(entries[p])} {p}\n" for p in sorted(entries)]
    manifest_bytes = "".join(manifest_lines).encode("utf-8")
    base_release = _sha256(manifest_bytes)

    rel_dir = releases_vol / base_release
    rel_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(rel_dir / "cap-kit-test.zip", "w") as zf:
        zf.writestr("MANIFEST", manifest_bytes)
        for path in sorted(entries):
            zf.writestr(path, entries[path])
    return base_release


def _setup_inputs_env(
    tmp_path: Path,
    *,
    env: str = ENV,
    kit_yaml: str | None = None,
    coding_agent_config: str | None = None,
    kill_switch: str | None = None,
    extra_release_entries: dict[str, bytes] | None = None,
    extra_input_files: dict[str, bytes] | None = None,
    include_codex_template: bool = True,
) -> dict[str, Any]:
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    for d in (releases_vol, inputs_vol, changes_vol):
        d.mkdir(parents=True, exist_ok=True)

    base_release = _make_full_release_zip(
        releases_vol,
        extra_entries=extra_release_entries,
        include_codex_template=include_codex_template,
    )

    files: dict[str, bytes] = {
        f"config/{env}/kit.yaml": (kit_yaml if kit_yaml is not None else _default_realistic_kit_yaml()).encode("utf-8"),
        f"config/{env}/coding-agent-config.json": (
            coding_agent_config if coding_agent_config is not None else _default_realistic_coding_agent_config()
        ).encode("utf-8"),
        f"config/{env}/kill-switch.json": (
            kill_switch if kill_switch is not None else _default_realistic_kill_switch()
        ).encode("utf-8"),
        f"config/{env}/client.json": b'{"claude_code": "2.1.312", "codex": "0.166.0"}\n',
    }
    if extra_input_files:
        files.update(extra_input_files)
    manifest_bytes = "".join(f"100644 {_sha256(files[p])} {p}\n" for p in sorted(files)).encode("utf-8")
    digest = _sha256(manifest_bytes)
    installed_dir = inputs_vol / env / digest
    for rel, data in files.items():
        p = installed_dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    (installed_dir / "INPUTS").write_bytes(manifest_bytes)

    return {
        "releases_volume": releases_vol,
        "inputs_volume": inputs_vol,
        "changes_volume": changes_vol,
        "base_release": base_release,
        "installed_digest": digest,
        "installed_dir": installed_dir,
    }


def test_edit_inputs_all_ops_kit_yaml_and_kill_switch_and_cli_return(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """Exercise set, delete, add_unique, and remove (by value) across kit.yaml and kill-switch.json."""
    env_dirs = _setup_inputs_env(
        tmp_path,
        kill_switch=_default_realistic_kill_switch(killed=["coding_fast"], indent=4, trailing_nl=False),
    )
    ops = [
        {"file": "kit.yaml", "op": "set", "path": ["warehouse_id"], "value": "wh22222222222222"},
        {"file": "kit.yaml", "op": "set", "path": ["terraform", "trace_view_days"], "value": 45},
        {"file": "kit.yaml", "op": "set", "path": ["bundles", "evals", "canary_pause_status"], "value": "UNPAUSED"},
        {"file": "kit.yaml", "op": "add_unique", "path": ["terraform", "model_service_users"], "value": "bob@example.com"},
        {"file": "kit.yaml", "op": "add_unique", "path": ["terraform", "trace_readers"], "value": "auditor@example.com"},
        {"file": "kit.yaml", "op": "remove", "path": ["terraform", "model_service_users"], "value": "admin@example.com"},
        {"file": "kit.yaml", "op": "delete", "path": ["terraform", "admin_app_name"]},
        {"file": "kit.yaml", "op": "delete", "path": ["model_labels", "coding_opus"]},
        {"file": "kill-switch.json", "op": "remove", "path": ["killed_model_services"], "value": "coding_fast"},
        {"file": "kill-switch.json", "op": "add_unique", "path": ["killed_model_services"], "value": "cap_assistant"},
    ]
    argv = [
        "--env", ENV,
        "--releases-volume", str(env_dirs["releases_volume"]),
        "--inputs-volume", str(env_dirs["inputs_volume"]),
        "--changes-volume", str(env_dirs["changes_volume"]),
        "--action", "edit_inputs",
        "--change-id", "edit-all-ops-1",
        "--base-release", env_dirs["base_release"],
        "--installed-digest", env_dirs["installed_digest"],
        "--edits-json", json.dumps(ops),
        "--note", "Multi-op input edit",
        "--by", "admin@example.com",
    ]
    ret = draft_change.main(argv)
    assert ret is None
    payload = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert payload["step"] == "draft"
    assert payload["ok"] is True
    assert payload["action"] == "edit_inputs"
    assert payload["change_url"] == "/change-sets/edit-all-ops-1"
    assert sorted(payload["files"]) == [
        f"modify config/{ENV}/kill-switch.json",
        f"modify config/{ENV}/kit.yaml",
    ]

    draft_files = env_dirs["changes_volume"] / "edit-all-ops-1" / "files" / "config" / ENV
    kit_text = (draft_files / "kit.yaml").read_text(encoding="utf-8")
    ops_changes = _load_ops_changes_module()
    assert ops_changes.check_plain_yaml(kit_text) == []
    assert plain_yaml.problems(kit_text) == []
    parsed_kit = yaml.safe_load(kit_text)
    assert parsed_kit["warehouse_id"] == "wh22222222222222"
    assert parsed_kit["terraform"]["trace_view_days"] == 45
    assert type(parsed_kit["terraform"]["trace_view_days"]) is int
    assert parsed_kit["bundles"]["evals"]["canary_pause_status"] == "UNPAUSED"
    assert parsed_kit["terraform"]["model_service_users"] == ["bob@example.com"]
    assert parsed_kit["terraform"]["trace_readers"] == ["auditor@example.com"]
    assert "admin_app_name" not in parsed_kit["terraform"]
    assert "coding_opus" not in parsed_kit["model_labels"]

    # Verify kill-switch.json preserved 4-space indent, key order, and no trailing newline!
    ks_text = (draft_files / "kill-switch.json").read_text(encoding="utf-8")
    assert not ks_text.endswith("\n")
    assert '    "killed_model_services"' in ks_text
    assert json.loads(ks_text) == {"killed_model_services": ["cap_assistant"]}

    # Verify validated `by` is folded into change.json["note"]!
    change_meta = json.loads((env_dirs["changes_volume"] / "edit-all-ops-1" / "change.json").read_text(encoding="utf-8"))
    assert change_meta["note"] == "by admin@example.com: Multi-op input edit"


def test_remove_op_by_match_key_and_strict_bool_int() -> None:
    """Verify remove by `match` on a list of objects (including bool vs int distinction and missing match refusal)."""
    doc: dict[str, Any] = {
        "items": [
            {"id": "a", "count": 1, "enabled": True},
            {"id": "b", "count": 1, "enabled": False},
            {"id": "c", "count": 2, "enabled": True},
        ]
    }
    # Strict type separation: {"count": True} must NOT match count=1!
    with pytest.raises(ValueError, match="no entry matching"):
        draft_change._apply_document_op(doc, {"op": "remove", "path": ["items"], "match": {"count": True}})

    # Multi-key match removes exactly {"id": "a", "count": 1, "enabled": True}
    changed = draft_change._apply_document_op(
        doc, {"op": "remove", "path": ["items"], "match": {"count": 1, "enabled": True}},
    )
    assert changed is True
    assert [item["id"] for item in doc["items"]] == ["b", "c"]

    # Removing an already-removed entry fails closed
    with pytest.raises(ValueError, match="no entry matching"):
        draft_change._apply_document_op(doc, {"op": "remove", "path": ["items"], "match": {"id": "a"}})


def test_dump_plain_yaml_quotes_all_strings_no_aliases_and_round_trips() -> None:
    """dump_plain_yaml quotes YAML_BOOLISH/NUMBERISH strings, keeps ints/bools plain, disables aliases, and round-trips."""
    ops_changes = _load_ops_changes_module()
    shared_list = ["yes", "no", "on", "off", "0123", "1e5", "0x1f", "2026-11-30"]
    doc = {
        "catalog": "yes",
        "num_str": "0123",
        "sci_str": "1e5",
        "plain_int": 30,
        "plain_float": 0.25,
        "plain_bool": True,
        "first_list": shared_list,
        "second_list": shared_list,
    }
    rendered = draft_change.dump_plain_yaml(doc)
    assert "&id" not in rendered and "*id" not in rendered
    assert '"yes"' in rendered
    assert '"0123"' in rendered
    assert '"1e5"' in rendered
    assert "plain_int: 30" in rendered
    assert "plain_bool: true" in rendered
    assert ops_changes.check_plain_yaml(rendered) == []
    assert plain_yaml.problems(rendered) == []
    reparsed = yaml.safe_load(rendered)
    assert draft_change._strict_equal(reparsed, doc)


@pytest.mark.parametrize(
    ("bad_file", "match_re"),
    [
        ("client.json", "client\\.json is not editable"),
        ("coding-agent-config.json", "set_harness_models"),
        ("accepted.yaml", "invalid file"),
        ("../kit.yaml", "invalid file"),
        ("identities.json", "invalid file"),
    ],
)
def test_edit_inputs_refuses_disallowed_files(tmp_path: Path, bad_file: str, match_re: str) -> None:
    env_dirs = _setup_inputs_env(tmp_path)
    ops = [{"file": bad_file, "op": "set", "path": ["foo"], "value": "bar"}]
    with pytest.raises(ValueError, match=match_re):
        draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id="edit-bad-file",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps(ops),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )
    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_edit_inputs_and_set_harness_models_enforce_8kb_and_50_ops_limits(tmp_path: Path) -> None:
    env_dirs = _setup_inputs_env(tmp_path)

    # > 8192 bytes refused for edit_inputs
    big_ops = [{"file": "kit.yaml", "op": "set", "path": ["warehouse_id"], "value": "x" * 9000}]
    with pytest.raises(ValueError, match="8192"):
        draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id="edit-too-big",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps(big_ops),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # > 8192 bytes refused for set_harness_models
    big_harness = {
        "agent": "CODING_AGENT_CLAUDE_CODE",
        "model_services": ["test_cat.cap_gateway." + "a" * 8200],
    }
    with pytest.raises(ValueError, match="8192"):
        draft_change.draft_change(
            action="set_harness_models",
            env=ENV,
            change_id="harness-too-big",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps(big_harness),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # > 50 ops refused for edit_inputs
    too_many_ops = [
        {"file": "kit.yaml", "op": "add_unique", "path": ["terraform", "model_service_users"], "value": f"u{i}@e.com"}
        for i in range(51)
    ]
    assert len(json.dumps(too_many_ops).encode("utf-8")) <= 8192
    with pytest.raises(ValueError, match="50"):
        draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id="edit-too-many-ops",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps(too_many_ops),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )
    assert list(env_dirs["changes_volume"].iterdir()) == []


@pytest.mark.parametrize(
    "op_entry",
    [
        {"file": "kit.yaml", "op": "set", "path": ["terraform", "trace_table"], "value": "test_cat.s.t"},
        {"file": "kit.yaml", "op": "delete", "path": ["terraform", "trace_table"]},
        {"file": "kit.yaml", "op": "add_unique", "path": ["terraform", "trace_table"], "value": "x"},
        {"file": "kit.yaml", "op": "remove", "path": ["terraform", "trace_table"], "value": "x"},
    ],
)
def test_edit_inputs_hard_refuses_trace_table(tmp_path: Path, op_entry: dict[str, Any]) -> None:
    env_dirs = _setup_inputs_env(tmp_path)
    with pytest.raises(ValueError, match="trace_table"):
        draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id="edit-trace-table",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps([op_entry]),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )
    assert list(env_dirs["changes_volume"].iterdir()) == []


@pytest.mark.parametrize(
    "bad_path",
    [
        ["alerts", "a\u200bb"],
        ["terraform", "a\u009bb"],
        ["model_labels", "a\U000e0041b"],
    ],
)
def test_edit_inputs_refuses_forbidden_unicode_in_path_u8(
    tmp_path: Path, bad_path: list[str]
) -> None:
    env_dirs = _setup_inputs_env(tmp_path)
    op_entry = {"file": "kit.yaml", "op": "set", "path": bad_path, "value": "ok"}
    with pytest.raises(ValueError, match="non-empty plain string key"):
        draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id="edit-bad-unicode",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps([op_entry]),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )
    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_edit_inputs_and_deploy_plan_validator_parity_on_all_immutable_and_bundle_immutable_keys(
    tmp_path: Path,
) -> None:
    """Parity test: draft_change.py and deploy.py's changes.check_kit_yaml refuse the exact same IMMUTABLE & BUNDLE_IMMUTABLE edits."""
    ops_changes = _load_ops_changes_module()
    env_dirs = _setup_inputs_env(tmp_path)
    old_kit = yaml.safe_load(_default_realistic_kit_yaml())

    # 1. Every single IMMUTABLE key
    for key in ops_changes.IMMUTABLE:
        mutated = yaml.safe_load(_default_realistic_kit_yaml())
        mutated[key] = "mutated-value-xyz"
        plan_problems = ops_changes.check_kit_yaml(old_kit, mutated)
        assert plan_problems, f"expected check_kit_yaml to refuse {key}"

        ops = [{"file": "kit.yaml", "op": "set", "path": [key], "value": "mutated-value-xyz"}]
        with pytest.raises(ValueError) as exc_info:
            draft_change.draft_change(
                action="edit_inputs",
                env=ENV,
                change_id=f"imm-{key}",
                base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"],
                edits_json=json.dumps(ops),
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"],
            )
        assert plan_problems[0] in str(exc_info.value)

    # 2. Every single BUNDLE_IMMUTABLE key
    for key in ops_changes.BUNDLE_IMMUTABLE:
        mutated = yaml.safe_load(_default_realistic_kit_yaml())
        mutated.setdefault("bundles", {}).setdefault("evals", {})[key] = "mutated-bundle-val"
        plan_problems = ops_changes.check_kit_yaml(old_kit, mutated)
        assert plan_problems, f"expected check_kit_yaml to refuse bundles.evals.{key}"

        ops = [{"file": "kit.yaml", "op": "set", "path": ["bundles", "evals", key], "value": "mutated-bundle-val"}]
        with pytest.raises(ValueError) as exc_info:
            draft_change.draft_change(
                action="edit_inputs",
                env=ENV,
                change_id=f"bimm-{key}",
                base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"],
                edits_json=json.dumps(ops),
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"],
            )
        assert plan_problems[0] in str(exc_info.value)

    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_edit_inputs_refuses_missing_delete_unchanged_set_noop_add_unique_and_type_mismatches(
    tmp_path: Path,
) -> None:
    env_dirs = _setup_inputs_env(tmp_path)

    def _run(ops: list[dict[str, Any]], cid: str) -> Any:
        return draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id=cid,
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps(ops),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # Deleting missing optional path -> refused
    with pytest.raises(ValueError, match="cannot delete missing path"):
        _run([{"file": "kit.yaml", "op": "delete", "path": ["terraform", "trace_row_filter_function"]}], "del-miss")

    # Deleting required keys -> refused
    with pytest.raises(ValueError, match="required"):
        _run([{"file": "kit.yaml", "op": "delete", "path": ["warehouse_id"]}], "del-req-top")
    with pytest.raises(ValueError, match="required"):
        _run([{"file": "kit.yaml", "op": "delete", "path": ["terraform", "model_service_users"]}], "del-req-tf")
    with pytest.raises(ValueError, match="required"):
        _run([{"file": "kill-switch.json", "op": "delete", "path": ["killed_model_services"]}], "del-req-ks")

    # Setting unchanged value -> refused
    with pytest.raises(ValueError, match="unchanged value"):
        _run([{"file": "kit.yaml", "op": "set", "path": ["warehouse_id"], "value": "wh11111111111111"}], "unch-str")
    with pytest.raises(ValueError, match="unchanged value"):
        _run([{"file": "kit.yaml", "op": "set", "path": ["terraform", "trace_view_days"], "value": 30}], "unch-int")

    # Duplicate add_unique no-op falls through to "nothing to draft" even though installed kit.yaml has comments!
    with pytest.raises(RuntimeError, match="nothing to draft"):
        _run(
            [{"file": "kit.yaml", "op": "add_unique", "path": ["terraform", "model_service_users"], "value": "admin@example.com"}],
            "noop-add-kit",
        )

    # Removing absent value -> refused
    with pytest.raises(ValueError, match="not present"):
        _run(
            [{"file": "kit.yaml", "op": "remove", "path": ["terraform", "model_service_users"], "value": "ghost@example.com"}],
            "rem-miss-kit",
        )
    with pytest.raises(ValueError, match="not present"):
        _run(
            [{"file": "kill-switch.json", "op": "remove", "path": ["killed_model_services"], "value": "coding_fast"}],
            "rem-miss-ks",
        )

    # Type mismatches: bool vs int, str vs list, int vs str
    with pytest.raises(ValueError, match="integer|type mismatch"):
        _run([{"file": "kit.yaml", "op": "set", "path": ["terraform", "trace_view_days"], "value": True}], "bool-int")
    with pytest.raises(ValueError, match="list of strings|type mismatch"):
        _run([{"file": "kit.yaml", "op": "set", "path": ["terraform", "model_service_users"], "value": "a@b.com"}], "str-list")
    with pytest.raises(ValueError, match="string|type mismatch"):
        _run([{"file": "kit.yaml", "op": "set", "path": ["warehouse_id"], "value": 12345}], "int-str")

    # Unknown keys in kit.yaml and kill-switch.json -> refused
    with pytest.raises(ValueError, match="unknown"):
        _run([{"file": "kit.yaml", "op": "set", "path": ["rogue_key"], "value": "x"}], "unk-top")
    with pytest.raises(ValueError, match="unknown"):
        _run([{"file": "kit.yaml", "op": "set", "path": ["terraform", "rogue_tf"], "value": "x"}], "unk-tf")
    with pytest.raises(ValueError, match="only path"):
        _run([{"file": "kill-switch.json", "op": "set", "path": ["extra"], "value": []}], "unk-ks")

    # Invalid eval_suite caught by verified release's changes.check_inputs!
    with pytest.raises(ValueError, match="eval_suite"):
        _run([{"file": "kit.yaml", "op": "set", "path": ["bundles", "evals", "eval_suite"], "value": "./suites/calibrated.yaml"}], "bad-suite")

    # Invalid kill-switch service (typo / undefined) -> refused
    with pytest.raises(ValueError, match="kills nothing"):
        _run([{"file": "kill-switch.json", "op": "add_unique", "path": ["killed_model_services"], "value": "typo_svc"}], "ks-typo")

    # cap_assistant in extra_model_services -> refused
    with pytest.raises(ValueError, match="cap_assistant"):
        _run([{"file": "kit.yaml", "op": "add_unique", "path": ["terraform", "extra_model_services"], "value": "cap_assistant"}], "extra-asst")

    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_edit_inputs_model_service_users_emits_red_access_flag_in_changes_report(tmp_path: Path) -> None:
    """Red access flag test: editing terraform.model_service_users emits `access changed: terraform.model_service_users`."""
    ops_changes = _load_ops_changes_module()
    env_dirs = _setup_inputs_env(tmp_path)
    ops = [
        {"file": "kit.yaml", "op": "add_unique", "path": ["terraform", "model_service_users"], "value": "devs-group"},
    ]
    res = draft_change.draft_change(
        action="edit_inputs",
        env=ENV,
        change_id="access-add-devs",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps(ops),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res["ok"] is True

    installed_dir = env_dirs["installed_dir"]
    listing = (installed_dir / "INPUTS").read_bytes()
    applied_tree = ops_changes.read_tree(installed_dir, ENV, listing)
    change_obj = ops_changes.load_change(env_dirs["changes_volume"] / "access-add-devs", ENV)
    with zipfile.ZipFile(env_dirs["releases_volume"] / env_dirs["base_release"] / "cap-kit-test.zip", "r") as zf:
        rel_paths = {line.split(" ", 2)[2] for line in zf.read("MANIFEST").decode("utf-8").splitlines() if line}
    new_tree = ops_changes.apply_change(applied_tree, env_dirs["base_release"], change_obj, env_dirs["base_release"], rel_paths, env=ENV)

    old_kit = yaml.safe_load(applied_tree[f"config/{ENV}/kit.yaml"][1].decode("utf-8"))
    new_kit = yaml.safe_load(new_tree[f"config/{ENV}/kit.yaml"][1].decode("utf-8"))
    report_lines = ops_changes.report(applied_tree, new_tree, ENV, kit_yaml=(old_kit, new_kit), load_yaml=yaml.safe_load)
    assert any("access changed: terraform.model_service_users" in line for line in report_lines), report_lines


def test_set_harness_models_happy_paths_claude_and_codex(tmp_path: Path) -> None:
    """Happy paths for CODING_AGENT_CLAUDE_CODE (with and without default_models) and CODING_AGENT_CODEX."""
    env_dirs = _setup_inputs_env(
        tmp_path,
        coding_agent_config=_default_realistic_coding_agent_config(indent=4, trailing_nl=True),
    )

    # 1. Claude Code with explicit model_services + default_models (drop coding_opus)
    claude_payload = {
        "agent": "CODING_AGENT_CLAUDE_CODE",
        "model_services": [
            "test_cat.cap_gateway.coding_default",
            "test_cat.cap_gateway.coding_fast",
        ],
        "default_models": {
            "default_model": "test_cat.cap_gateway.coding_default",
            "default_sonnet_model": "test_cat.cap_gateway.coding_default",
            "default_haiku_model": "test_cat.cap_gateway.coding_fast",
        },
    }
    res = draft_change.draft_change(
        action="set_harness_models",
        env=ENV,
        change_id="harness-claude-1",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps(claude_payload),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res["ok"] is True
    assert res["action"] == "set_harness_models"
    assert res["files"] == [f"modify config/{ENV}/coding-agent-config.json"]

    cfg_path = env_dirs["changes_volume"] / "harness-claude-1" / "files" / "config" / ENV / "coding-agent-config.json"
    cfg_text = cfg_path.read_text(encoding="utf-8")
    assert cfg_text.endswith("\n")
    assert '    "default_agent"' in cfg_text  # 4-space indent preserved
    parsed = json.loads(cfg_text)
    assert list(parsed.keys()) == ["default_agent", "enabled_agents", "mcp_servers"]  # key order preserved
    claude_cfg = parsed["enabled_agents"][0]["config"]
    assert claude_cfg["models"]["model_services"] == claude_payload["model_services"]
    assert claude_cfg["default_models"] == claude_payload["default_models"]

    # 2. Claude Code reordering model_services with default_models omitted (preserves existing default_models)
    reorder_payload = {
        "agent": "CODING_AGENT_CLAUDE_CODE",
        "model_services": [
            "test_cat.cap_gateway.coding_fast",
            "test_cat.cap_gateway.coding_default",
            "test_cat.cap_gateway.coding_opus",
        ],
    }
    res2 = draft_change.draft_change(
        action="set_harness_models",
        env=ENV,
        change_id="harness-claude-reorder",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps(reorder_payload),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res2["ok"] is True

    # 3. Codex with a second GPT-6.1-Sol-backed service whose template is in MANIFEST
    extra_codex_yml = (
        "resources:\n"
        "  model_services:\n"
        "    coding_codex_alt:\n"
        "      model_service_id: coding_codex_alt\n"
        "      config:\n"
        "        routing:\n"
        "          destinations:\n"
        "            - name: gpt-6-1-sol\n"
        "              pay_per_token_config:\n"
        "                model: models/system.ai.databricks-gpt-6-1-sol\n"
    ).encode("utf-8")
    kit_with_alt = _default_realistic_kit_yaml().replace(
        'extra_model_services: ["coding_opus"]',
        'extra_model_services: ["coding_opus", "coding_codex_alt"]',
    )
    env_codex = _setup_inputs_env(
        tmp_path / "codex_ok",
        kit_yaml=kit_with_alt,
        extra_release_entries={"bundles/core/resources/model_services_codex_alt.yml": extra_codex_yml},
    )
    codex_payload = {
        "agent": "CODING_AGENT_CODEX",
        "model_services": [
            "test_cat.cap_gateway.coding_codex",
            "test_cat.cap_gateway.coding_codex_alt",
        ],
        "default_models": {
            "default_model": "test_cat.cap_gateway.coding_codex_alt",
        },
    }
    res3 = draft_change.draft_change(
        action="set_harness_models",
        env=ENV,
        change_id="harness-codex-1",
        base_release=env_codex["base_release"],
        installed_digest=env_codex["installed_digest"],
        edits_json=json.dumps(codex_payload),
        releases_volume=env_codex["releases_volume"],
        inputs_volume=env_codex["inputs_volume"],
        changes_volume=env_codex["changes_volume"],
    )
    assert res3["ok"] is True


def test_set_harness_models_refuses_cap_assistant_unknown_ungranted_defaults_codex_uncovered_and_update_mask(
    tmp_path: Path,
) -> None:
    env_dirs = _setup_inputs_env(tmp_path)

    def _run(payload: dict[str, Any], cid: str, dirs: dict[str, Any] = env_dirs) -> Any:
        return draft_change.draft_change(
            action="set_harness_models",
            env=ENV,
            change_id=cid,
            base_release=dirs["base_release"],
            installed_digest=dirs["installed_digest"],
            edits_json=json.dumps(payload),
            releases_volume=dirs["releases_volume"],
            inputs_volume=dirs["inputs_volume"],
            changes_volume=dirs["changes_volume"],
        )

    # 1. Hard refuse cap_assistant (FQDN, short name, [1m] suffix; in model_services AND default_models)
    # Use a kit.yaml that even lists cap_assistant in extra_model_services to prove the dedicated
    # cap_assistant guard fires independently of granted-services checks (kills M5 mutant!).
    asst_extra_kit = _default_realistic_kit_yaml().replace(
        'extra_model_services: ["coding_opus"]',
        'extra_model_services: ["coding_opus", "cap_assistant"]',
    )
    env_asst_extra = _setup_inputs_env(tmp_path / "asst_extra", kit_yaml=asst_extra_kit)
    for bad_asst in (
        "test_cat.cap_gateway.cap_assistant",
        "cap_assistant",
        "test_cat.cap_gateway.cap_assistant[1m]",
    ):
        with pytest.raises(ValueError, match="admin-only cap_assistant"):
            _run(
                {
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "model_services": ["test_cat.cap_gateway.coding_default", bad_asst],
                },
                "ref-asst-list",
                dirs=env_asst_extra,
            )
        with pytest.raises(ValueError, match="admin-only cap_assistant"):
            _run(
                {
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "model_services": ["test_cat.cap_gateway.coding_default"],
                    "default_models": {"default_model": bad_asst},
                },
                "ref-asst-def",
                dirs=env_asst_extra,
            )

    # 2. Unknown org service (not in anchored bundles/core/resources/model_services*.yml)
    with pytest.raises(ValueError, match="isn't a model service bundles/core creates"):
        _run(
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["test_cat.cap_gateway.does_not_exist"],
                "default_models": {"default_model": "test_cat.cap_gateway.does_not_exist"},
            },
            "ref-unknown-svc",
        )

    # 3. Wrong catalog
    with pytest.raises(ValueError, match="isn't in this environment's catalog"):
        _run(
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["other_cat.cap_gateway.coding_default"],
                "default_models": {"default_model": "other_cat.cap_gateway.coding_default"},
            },
            "ref-wrong-cat",
        )

    # 4. Defined in bundles/core (coding_opus) but NOT in extra_model_services -> refused
    no_extra_kit = _default_realistic_kit_yaml().replace('extra_model_services: ["coding_opus"]', "extra_model_services: []")
    env_no_extra = _setup_inputs_env(tmp_path / "no_extra", kit_yaml=no_extra_kit)
    with pytest.raises(ValueError, match="gets no EXECUTE grants"):
        _run(
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["test_cat.cap_gateway.coding_default", "test_cat.cap_gateway.coding_opus"],
                "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
            },
            "ref-ungranted",
            dirs=env_no_extra,
        )

    # 5. default_models value outside model_services (both explicit AND inherited)
    with pytest.raises(ValueError, match="not in CODING_AGENT_CLAUDE_CODE's model_services"):
        _run(
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["test_cat.cap_gateway.coding_default"],
                "default_models": {"default_model": "test_cat.cap_gateway.coding_fast"},
            },
            "ref-def-outside",
        )
    with pytest.raises(ValueError, match="not in CODING_AGENT_CLAUDE_CODE's model_services"):
        # Omitting default_models leaves existing default_opus_model pointing to coding_opus which was dropped!
        _run(
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["test_cat.cap_gateway.coding_default"],
            },
            "ref-inherited-def-outside",
        )

    # 6. Uncovered Codex backing model (coding_default is backed by databricks-claude-sonnet-5-5 -> no codex-models template!)
    with pytest.raises(ValueError, match="no codex-models template"):
        _run(
            {
                "agent": "CODING_AGENT_CODEX",
                "model_services": [
                    "test_cat.cap_gateway.coding_codex",
                    "test_cat.cap_gateway.coding_default",
                ],
                "default_models": {"default_model": "test_cat.cap_gateway.coding_codex"},
            },
            "ref-codex-uncovered",
        )

    # 7. Non-update_mask top-level key in coding-agent-config.json -> refused
    bad_cfg = json.loads(_default_realistic_coding_agent_config())
    bad_cfg["unsupported_drift_field"] = True
    env_bad_mask = _setup_inputs_env(tmp_path / "bad_mask", coding_agent_config=json.dumps(bad_cfg, indent=2) + "\n")
    with pytest.raises(ValueError, match="outside update_mask"):
        _run(
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["test_cat.cap_gateway.coding_default"],
                "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
            },
            "ref-update-mask",
            dirs=env_bad_mask,
        )

    # 8. Unchanged edit -> refused ("nothing to draft")
    with pytest.raises(RuntimeError, match="nothing to draft"):
        _run(
            {
                "agent": "CODING_AGENT_CODEX",
                "model_services": ["test_cat.cap_gateway.coding_codex"],
                "default_models": {"default_model": "test_cat.cap_gateway.coding_codex"},
            },
            "ref-unchanged",
        )

    # 9. Empty model_services and duplicate model_services -> refused
    with pytest.raises(ValueError, match="non-empty"):
        _run({"agent": "CODING_AGENT_CODEX", "model_services": []}, "ref-empty")
    with pytest.raises(ValueError, match="duplicate"):
        _run(
            {
                "agent": "CODING_AGENT_CODEX",
                "model_services": ["test_cat.cap_gateway.coding_codex", "test_cat.cap_gateway.coding_codex"],
            },
            "ref-dup",
        )

    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_tampered_anchored_model_services_yml_refused_before_extraction(tmp_path: Path) -> None:
    """Tampering with bundles/core/resources/model_services.yml in release zip must fail closed with nothing extracted."""
    env_dirs = _setup_inputs_env(tmp_path)
    base_release = env_dirs["base_release"]
    zip_path = env_dirs["releases_volume"] / base_release / "cap-kit-test.zip"

    with zipfile.ZipFile(zip_path, "r") as zin:
        contents = {name: zin.read(name) for name in zin.namelist()}
    contents["bundles/core/resources/model_services.yml"] = b"resources:\n  model_services: {}\n"
    with zipfile.ZipFile(zip_path, "w") as zout:
        for name, data in contents.items():
            zout.writestr(name, data)

    extract_dest = tmp_path / "should_not_exist_ms"
    with pytest.raises(ValueError, match="SHA-256 does not match MANIFEST"):
        draft_change._extract_verified_release(env_dirs["releases_volume"], base_release, extract_dest)
    assert not extract_dest.exists()


# ==============================================================================
# Release L1a Review Fixes: Drift, Parity, Plain-YAML Guard, M9/M13/M14/M18/M22
# ==============================================================================

CODING_AGENT_CONFIG_TF = REPO_ROOT / "infra" / "terraform" / "workspace" / "coding_agent_config.tf"
KIT_TF = REPO_ROOT / "infra" / "terraform" / "workspace" / "kit.tf"
BUNDLE_VARS_MAIN_TF = REPO_ROOT / "infra" / "terraform" / "workspace" / "modules" / "bundle-vars" / "main.tf"


def _parse_hcl_str_list(tf_text: str, local_name: str) -> frozenset[str]:
    match = re.search(rf"\b{re.escape(local_name)}\s*=\s*\[([^\]]+)\]", tf_text, flags=re.DOTALL)
    assert match is not None, f"could not find HCL list local `{local_name}`"
    items = re.findall(r'"([^"]+)"', match.group(1))
    assert items, f"HCL list local `{local_name}` parsed empty"
    return frozenset(items)


def _load_repo_coding_agent_config_module() -> Any:
    import importlib.util

    spec = importlib.util.spec_from_file_location("test_repo_coding_agent_config", CODING_AGENT_CONFIG_PY_SRC)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_coding_agent_update_mask_matches_terraform_drift_check() -> None:
    """Fix 1 (kills M18/V1-V4): ops/cap_kit_ops/coding_agent_config.py constants stay in step with Terraform & schema."""
    cac = _load_repo_coding_agent_config_module()
    tf_text = CODING_AGENT_CONFIG_TF.read_text(encoding="utf-8")
    matches = re.findall(r'update_mask\s*=\s*\[\s*"([^"]+)"\s*\]', tf_text)
    assert len(matches) == 1, f"expected 1 update_mask declaration in coding_agent_config.tf, found {matches}"
    tf_fields = frozenset(field.strip() for field in matches[0].split(",") if field.strip())
    assert tf_fields == cac.CODING_AGENT_UPDATE_MASK_KEYS
    assert cac.ALLOWED_CODING_AGENTS == frozenset({"CODING_AGENT_CLAUDE_CODE", "CODING_AGENT_CODEX"})
    assert cac.ALLOWED_HARNESS_CONFIG_KEYS == frozenset({
        "models",
        "default_models",
        "http_headers",
        "smart_routing",
        "tracing",
        "agent_native_config",
    })
    assert cac.CLAUDE_DEFAULT_MODEL_KEYS == frozenset({
        "default_model",
        "default_opus_model",
        "default_sonnet_model",
        "default_haiku_model",
    })


def test_kit_yaml_schema_matches_terraform_kit_tf_and_bundle_vars_drift_check() -> None:
    """Fix 1 (kills M18): kit.yaml allowlisted schema matches kit.tf (top + terraform.*) and bundle-vars (bundles.*)."""
    kit_tf_text = KIT_TF.read_text(encoding="utf-8")
    bundle_vars_text = BUNDLE_VARS_MAIN_TF.read_text(encoding="utf-8")

    assert _parse_hcl_str_list(kit_tf_text, "kit_top_required") == draft_change.KIT_TOP_REQUIRED
    assert _parse_hcl_str_list(kit_tf_text, "kit_top_optional") == draft_change.KIT_TOP_OPTIONAL
    assert _parse_hcl_str_list(kit_tf_text, "kit_tf_required") == draft_change.KIT_TF_REQUIRED
    assert _parse_hcl_str_list(kit_tf_text, "kit_tf_optional") == draft_change.KIT_TF_OPTIONAL
    assert _parse_hcl_str_list(kit_tf_text, "kit_tf_strings") == draft_change.KIT_TF_STRINGS
    assert _parse_hcl_str_list(kit_tf_text, "kit_tf_lists") == draft_change.KIT_TF_LISTS
    assert _parse_hcl_str_list(kit_tf_text, "kit_policy_required") == draft_change.KIT_POLICY_REQUIRED
    assert _parse_hcl_str_list(kit_tf_text, "kit_policy_strings") == draft_change.KIT_POLICY_STRINGS
    assert draft_change.KIT_POLICY_ATTRIBUTES == (draft_change.KIT_POLICY_REQUIRED | draft_change.KIT_POLICY_STRINGS)

    # Top-level section names in kit.tf's kit_unknown check must match the sections handled by _validate_kit_yaml_op.
    top_sections_match = re.search(
        r"concat\(local\.kit_top_required,\s*local\.kit_top_optional,\s*\[([^\]]+)\]\)",
        kit_tf_text,
    )
    assert top_sections_match is not None, "could not find top-level sections list in kit.tf"
    tf_top_sections = frozenset(re.findall(r'"([^"]+)"', top_sections_match.group(1)))
    assert tf_top_sections == frozenset({"terraform", "model_labels", "bundles"})

    # Every terraform.* key must be accounted for by strings, lists, or dedicated int/mapping handlers.
    tf_all = draft_change.KIT_TF_REQUIRED | draft_change.KIT_TF_OPTIONAL
    tf_special = tf_all - (draft_change.KIT_TF_STRINGS | draft_change.KIT_TF_LISTS)
    assert tf_special == frozenset({"trace_view_days", "grant_policies", "pilot_model_service_users"})

    # Bundle names must stay in step with modules/bundle-vars/main.tf.
    assert _parse_hcl_str_list(bundle_vars_text, "bundle_names") == draft_change.KIT_BUNDLES


def test_kit_default_model_services_matches_model_services_yml() -> None:
    """Fix 8 (V5): KIT_DEFAULT_MODEL_SERVICES equals bundles/core/resources/model_services.yml service names minus admin/eval-only services."""
    cac = _load_repo_coding_agent_config_module()
    doc = yaml.safe_load(MODEL_SERVICES_YML_SRC.read_text(encoding="utf-8"))
    svc_map = doc["resources"]["model_services"]
    service_names = frozenset(str(val.get("model_service_id") or key) for key, val in svc_map.items())
    assert "cap_assistant" in service_names and "cap_judge" in service_names
    assert cac.ADMIN_ONLY_MODEL_SERVICES == frozenset({"cap_assistant"})
    assert cac.EVAL_ONLY_MODEL_SERVICES == frozenset({"cap_judge"})
    assert cac.KIT_DEFAULT_MODEL_SERVICES == service_names - cac.ADMIN_ONLY_MODEL_SERVICES - cac.EVAL_ONLY_MODEL_SERVICES


def test_edit_inputs_refuses_anchor_alias_kit_yaml_before_yaml_safe_load(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Fix 2 (kills M13): installed kit.yaml with YAML anchor/alias is refused by check_plain_yaml BEFORE yaml.safe_load."""
    anchored_kit = (
        _default_realistic_kit_yaml()
        .replace('warehouse_id: "wh11111111111111"', 'warehouse_id: &a "wh11111111111111"')
        .replace('admin_app_name: "cap-admin"', "admin_app_name: *a")
    )
    assert "&a" in anchored_kit and "*a" in anchored_kit
    env_dirs = _setup_inputs_env(tmp_path, kit_yaml=anchored_kit)

    safe_load_calls: list[Any] = []

    def _forbid_safe_load(*args: Any, **kwargs: Any) -> Any:
        safe_load_calls.append((args, kwargs))
        raise AssertionError("yaml.safe_load must not be called before plain-YAML guard refuses anchors/aliases")

    monkeypatch.setattr(yaml, "safe_load", _forbid_safe_load)

    ops = [{"file": "kit.yaml", "op": "set", "path": ["terraform", "trace_view_days"], "value": 45}]
    with pytest.raises(ValueError, match=r"installed kit\.yaml is not plain YAML.*(anchor|alias)"):
        draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id="edit-anchored-kit",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps(ops),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )
    assert safe_load_calls == []
    assert list(env_dirs["changes_volume"].iterdir()) == []

    # Also verify plain_yaml.problems acts as an independent pre-safe_load guard even if check_plain_yaml returns [].
    class _NoopChanges:
        @staticmethod
        def check_plain_yaml(_text: str) -> list[str]:
            return []

    anchored_path = tmp_path / "anchored_kit.yaml"
    anchored_path.write_text(anchored_kit, encoding="utf-8")
    with pytest.raises(ValueError, match=r"plain_yaml check.*(anchor|alias)"):
        draft_change._read_plain_kit_yaml(anchored_path, _NoopChanges())  # type: ignore[arg-type]
    assert safe_load_calls == []


def test_edit_inputs_refuses_undefined_extra_model_services_and_allows_defined(tmp_path: Path) -> None:
    """Fix 3 (kills M22): edit_inputs refuses setting/adding undefined services (or cap_assistant) in extra_model_services."""
    env_dirs = _setup_inputs_env(tmp_path)

    def _run(ops: list[dict[str, Any]], cid: str, dirs: dict[str, Any] = env_dirs) -> Any:
        return draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id=cid,
            base_release=dirs["base_release"],
            installed_digest=dirs["installed_digest"],
            edits_json=json.dumps(ops),
            releases_volume=dirs["releases_volume"],
            inputs_volume=dirs["inputs_volume"],
            changes_volume=dirs["changes_volume"],
        )

    # add_unique with undefined service -> refused
    with pytest.raises(ValueError, match="not defined in bundles/core"):
        _run(
            [{"file": "kit.yaml", "op": "add_unique", "path": ["terraform", "extra_model_services"], "value": "no_such_svc"}],
            "extra-add-undef",
        )

    # set with undefined service -> refused
    with pytest.raises(ValueError, match="not defined in bundles/core"):
        _run(
            [{"file": "kit.yaml", "op": "set", "path": ["terraform", "extra_model_services"], "value": ["coding_opus", "no_such_svc"]}],
            "extra-set-undef",
        )

    # set with cap_assistant -> refused
    with pytest.raises(ValueError, match="cap_assistant"):
        _run(
            [{"file": "kit.yaml", "op": "set", "path": ["terraform", "extra_model_services"], "value": ["coding_opus", "cap_assistant"]}],
            "extra-set-asst",
        )

    # set with duplicate entries -> refused
    with pytest.raises(ValueError, match="duplicate"):
        _run(
            [{"file": "kit.yaml", "op": "set", "path": ["terraform", "extra_model_services"], "value": ["coding_opus", "coding_opus"]}],
            "extra-set-dup",
        )

    assert list(env_dirs["changes_volume"].iterdir()) == []

    # Positive check: adding a defined service (coding_opus from model_services_dev.yml) succeeds.
    kit_no_extra = _default_realistic_kit_yaml().replace('extra_model_services: ["coding_opus"]', "extra_model_services: []")
    env_no_extra = _setup_inputs_env(tmp_path / "no_extra_ok", kit_yaml=kit_no_extra)
    res = _run(
        [{"file": "kit.yaml", "op": "add_unique", "path": ["terraform", "extra_model_services"], "value": "coding_opus"}],
        "extra-add-valid",
        dirs=env_no_extra,
    )
    assert res["ok"] is True


def test_set_op_refuses_json_type_changes_strictly(tmp_path: Path) -> None:
    """Fix 4 (kills M9): _apply_document_op and edit_inputs refuse every JSON type change on `set`."""
    # Direct _apply_document_op tests hit the type-preservation guard directly (independent of schema pre-checks).
    cases: list[tuple[dict[str, Any], list[str], Any]] = [
        ({"terraform": {"trace_view_days": 30}}, ["terraform", "trace_view_days"], "30"),
        ({"terraform": {"trace_view_days": 30}}, ["terraform", "trace_view_days"], True),
        ({"terraform": {"trace_view_days": 30}}, ["terraform", "trace_view_days"], 30.0),
        ({"flag": True}, ["flag"], 1),
        ({"warehouse_id": "wh111"}, ["warehouse_id"], 111),
        ({"terraform": {"model_service_users": ["a@b.com"]}}, ["terraform", "model_service_users"], "a@b.com"),
        ({"model_labels": {"coding_default": "Default"}}, ["model_labels"], ["coding_default"]),
    ]
    for doc, path, bad_val in cases:
        before = json.dumps(doc, sort_keys=True)
        with pytest.raises(ValueError, match="type mismatch"):
            draft_change._apply_document_op(doc, {"op": "set", "path": path, "value": bad_val})
        assert json.dumps(doc, sort_keys=True) == before

    # End-to-end edit_inputs also refuses string-for-int, bool-for-int, int-for-str, and str-for-list.
    env_dirs = _setup_inputs_env(tmp_path)
    for cid, op in (
        ("m9-int-to-str", {"file": "kit.yaml", "op": "set", "path": ["terraform", "trace_view_days"], "value": "45"}),
        ("m9-int-to-bool", {"file": "kit.yaml", "op": "set", "path": ["terraform", "trace_view_days"], "value": False}),
        ("m9-str-to-int", {"file": "kit.yaml", "op": "set", "path": ["warehouse_id"], "value": 999}),
        ("m9-list-to-str", {"file": "kit.yaml", "op": "set", "path": ["terraform", "obs_readers"], "value": "x@y.com"}),
    ):
        with pytest.raises(ValueError):
            draft_change.draft_change(
                action="edit_inputs",
                env=ENV,
                change_id=cid,
                base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"],
                edits_json=json.dumps([op]),
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"],
            )
    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_edit_inputs_round_trip_check_catches_corrupted_dump_plain_yaml(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Fix 4 (kills M14): corrupted/non-round-tripping dump_plain_yaml output is caught and refused with ValueError."""
    env_dirs = _setup_inputs_env(tmp_path)
    real_dump = draft_change.dump_plain_yaml

    # Case 1: valid plain YAML whose parsed value disagrees with `doc` (45 -> 99),
    # so check_plain_yaml, plain_yaml.problems, check_kit_yaml, and check_inputs would all pass!
    def _corrupted_value_dump(doc: Any) -> str:
        corrupted = json.loads(json.dumps(doc))
        corrupted["terraform"]["trace_view_days"] = 99
        return real_dump(corrupted)

    monkeypatch.setattr(draft_change, "dump_plain_yaml", _corrupted_value_dump)

    ops = [{"file": "kit.yaml", "op": "set", "path": ["terraform", "trace_view_days"], "value": 45}]
    with pytest.raises(ValueError, match="round-trip equality check"):
        draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id="edit-bad-roundtrip-val",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps(ops),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # Case 2: type drift on serialization (int 45 serialized as quoted string "45")
    def _corrupted_type_dump(doc: Any) -> str:
        return real_dump(doc).replace("trace_view_days: 45", 'trace_view_days: "45"')

    monkeypatch.setattr(draft_change, "dump_plain_yaml", _corrupted_type_dump)
    with pytest.raises(ValueError, match="round-trip equality check"):
        draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id="edit-bad-roundtrip-type",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps(ops),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )
    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_dump_json_preserving_format_non_ascii_and_unicode_escapes(tmp_path: Path) -> None:
    """Fix 5: untouched non-ASCII chars (e.g. em-dashes) stay literal when installed JSON has no \\u escapes."""
    raw_literal = '{\n  "title": "Coding — default",\n  "items": [\n    "a"\n  ]\n}\n'
    doc_literal = json.loads(raw_literal)
    doc_literal["items"] = ["a", "b"]
    dumped_literal = draft_change._dump_json_preserving_format(doc_literal, raw_literal)
    assert "Coding — default" in dumped_literal
    assert "\\u2014" not in dumped_literal

    raw_escaped = '{\n  "title": "Coding \\u2014 default",\n  "items": [\n    "a"\n  ]\n}\n'
    doc_escaped = json.loads(raw_escaped)
    doc_escaped["items"] = ["a", "b"]
    dumped_escaped = draft_change._dump_json_preserving_format(doc_escaped, raw_escaped)
    assert "Coding \\u2014 default" in dumped_escaped
    assert "—" not in dumped_escaped

    # End-to-end set_harness_models with an em-dash in an untouched field of coding-agent-config.json.
    cfg_doc = json.loads(_default_realistic_coding_agent_config())
    cfg_doc["enabled_agents"][0]["config"]["agent_native_config"] = {
        "claude_code": {
            "managed_settings": {
                "companyAnnouncements": ["Default — everyday coding"],
            }
        }
    }
    raw_cfg = json.dumps(cfg_doc, indent=2, sort_keys=False, ensure_ascii=False) + "\n"
    assert "Default — everyday coding" in raw_cfg
    assert "\\u" not in raw_cfg

    env_dirs = _setup_inputs_env(tmp_path, coding_agent_config=raw_cfg)
    payload = {
        "agent": "CODING_AGENT_CLAUDE_CODE",
        "model_services": [
            "test_cat.cap_gateway.coding_default",
            "test_cat.cap_gateway.coding_fast",
        ],
        "default_models": {
            "default_model": "test_cat.cap_gateway.coding_default",
            "default_sonnet_model": "test_cat.cap_gateway.coding_default",
            "default_haiku_model": "test_cat.cap_gateway.coding_fast",
        },
    }
    res = draft_change.draft_change(
        action="set_harness_models",
        env=ENV,
        change_id="harness-non-ascii",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps(payload),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res["ok"] is True
    out_cfg = (
        env_dirs["changes_volume"] / "harness-non-ascii" / "files" / "config" / ENV / "coding-agent-config.json"
    ).read_text(encoding="utf-8")
    assert "Default — everyday coding" in out_cfg
    assert "\\u2014" not in out_cfg


def test_edit_inputs_and_set_harness_models_fold_by_into_change_note(tmp_path: Path) -> None:
    """Fix 7: validated `by` is folded into change.json["note"] for both edit_inputs and set_harness_models."""
    env_dirs = _setup_inputs_env(tmp_path)
    edit_ops = json.dumps([{"file": "kit.yaml", "op": "set", "path": ["terraform", "trace_view_days"], "value": 60}])
    harness_payload = json.dumps({
        "agent": "CODING_AGENT_CLAUDE_CODE",
        "model_services": [
            "test_cat.cap_gateway.coding_default",
            "test_cat.cap_gateway.coding_fast",
        ],
        "default_models": {
            "default_model": "test_cat.cap_gateway.coding_default",
            "default_sonnet_model": "test_cat.cap_gateway.coding_default",
            "default_haiku_model": "test_cat.cap_gateway.coding_fast",
        },
    })

    cases = [
        ("edit_inputs", edit_ops, "note-edit-both", "alice@example.com\r\n", "Extend trace window", "by alice@example.com: Extend trace window"),
        ("edit_inputs", edit_ops, "note-edit-by-only", "alice@example.com", "", "by alice@example.com"),
        ("edit_inputs", edit_ops, "note-edit-note-only", "", "Extend trace window", "Extend trace window"),
        ("set_harness_models", harness_payload, "note-harness-both", "bob@example.com", "Drop opus", "by bob@example.com: Drop opus"),
        ("set_harness_models", harness_payload, "note-harness-by-only", "bob@example.com", "", "by bob@example.com"),
        ("set_harness_models", harness_payload, "note-harness-note-only", "", "Drop opus", "Drop opus"),
    ]
    for action, payload_json, cid, by_val, note_val, expected_note in cases:
        res = draft_change.draft_change(
            action=action,
            env=ENV,
            change_id=cid,
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=payload_json,
            by=by_val,
            note=note_val,
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )
        assert res["ok"] is True
        meta = json.loads((env_dirs["changes_volume"] / cid / "change.json").read_text(encoding="utf-8"))
        assert meta["note"] == expected_note


def test_edit_inputs_and_set_harness_models_require_non_empty_installed_digest(tmp_path: Path) -> None:
    """Fix 8: both edit_inputs and set_harness_models refuse empty installed_digest early with a clear message."""
    env_dirs = _setup_inputs_env(tmp_path)
    # Even if a v0 config/<env> directory exists under releases_volume, editing inputs requires an installed digest.
    v0_dir = env_dirs["releases_volume"] / "config" / ENV
    v0_dir.mkdir(parents=True, exist_ok=True)
    (v0_dir / "kit.yaml").write_text(_default_realistic_kit_yaml(), encoding="utf-8")
    (v0_dir / "coding-agent-config.json").write_text(_default_realistic_coding_agent_config(), encoding="utf-8")
    (v0_dir / "kill-switch.json").write_text(_default_realistic_kill_switch(), encoding="utf-8")
    (v0_dir / "client.json").write_text('{"claude_code": "2.1.312"}\n', encoding="utf-8")

    expected_msg = (
        "installed_digest is required for edit_inputs/set_harness_models: "
        "run bootstrap/upgrade before editing inputs"
    )
    with pytest.raises(ValueError, match=re.escape(expected_msg)):
        draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id="edit-empty-digest",
            base_release=env_dirs["base_release"],
            installed_digest="",
            edits_json=json.dumps([{"file": "kit.yaml", "op": "set", "path": ["terraform", "trace_view_days"], "value": 45}]),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    with pytest.raises(ValueError, match=re.escape(expected_msg)):
        draft_change.draft_change(
            action="set_harness_models",
            env=ENV,
            change_id="harness-empty-digest",
            base_release=env_dirs["base_release"],
            installed_digest="",
            edits_json=json.dumps({
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["test_cat.cap_gateway.coding_default"],
                "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_edit_inputs_and_set_harness_models_refuse_digest_mismatch(tmp_path: Path) -> None:
    """Installed inputs on disk that do not hash to `installed_digest` are refused for both actions."""
    edit_ops = json.dumps([{"file": "kit.yaml", "op": "set", "path": ["terraform", "trace_view_days"], "value": 45}])
    harness_payload = json.dumps({
        "agent": "CODING_AGENT_CLAUDE_CODE",
        "model_services": ["test_cat.cap_gateway.coding_default"],
        "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
    })

    for action, payload_json, cid in (
        ("edit_inputs", edit_ops, "edit-digest-mismatch"),
        ("set_harness_models", harness_payload, "harness-digest-mismatch"),
    ):
        env_dirs = _setup_inputs_env(tmp_path / action)
        installed_dir = env_dirs["inputs_volume"] / ENV / env_dirs["installed_digest"]
        # Tamper with an installed file AND remove INPUTS so the digest check itself fires (not INPUTS manifest mismatch).
        (installed_dir / "config" / ENV / "kill-switch.json").write_text(
            '{"killed_model_services": ["coding_fast"]}\n',
            encoding="utf-8",
        )
        (installed_dir / "INPUTS").unlink()

        with pytest.raises(ValueError, match="installed inputs digest mismatch"):
            draft_change.draft_change(
                action=action,
                env=ENV,
                change_id=cid,
                base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"],
                edits_json=payload_json,
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"],
            )
        assert list(env_dirs["changes_volume"].iterdir()) == []


def test_edit_inputs_and_set_harness_models_refuse_inputs_manifest_mismatch(tmp_path: Path) -> None:
    """Tampering an input file after INPUTS was written is refused with the INPUTS manifest mismatch error."""
    edit_ops = json.dumps([{"file": "kit.yaml", "op": "set", "path": ["terraform", "trace_view_days"], "value": 45}])
    harness_payload = json.dumps({
        "agent": "CODING_AGENT_CLAUDE_CODE",
        "model_services": ["test_cat.cap_gateway.coding_default"],
        "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
    })

    for action, payload_json, cid in (
        ("edit_inputs", edit_ops, "edit-manifest-mismatch"),
        ("set_harness_models", harness_payload, "harness-manifest-mismatch"),
    ):
        env_dirs = _setup_inputs_env(tmp_path / action)
        installed_dir = env_dirs["inputs_volume"] / ENV / env_dirs["installed_digest"]
        (installed_dir / "config" / ENV / "kill-switch.json").write_text(
            '{"killed_model_services": ["coding_fast"]}\n',
            encoding="utf-8",
        )

        with pytest.raises(ValueError, match="installed inputs directory does not match its INPUTS manifest"):
            draft_change.draft_change(
                action=action,
                env=ENV,
                change_id=cid,
                base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"],
                edits_json=payload_json,
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"],
            )
        assert list(env_dirs["changes_volume"].iterdir()) == []


def test_set_harness_models_kit_yaml_readback_tripwire(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Fix 6 (kills N2): set_harness_models refuses if sibling kit.yaml is modified in bytes or parsed value."""
    payload = json.dumps({
        "agent": "CODING_AGENT_CLAUDE_CODE",
        "model_services": ["test_cat.cap_gateway.coding_default"],
        "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
    })
    orig_write_text = Path.write_text

    # Case 1: raw byte change only (parsed YAML identical, e.g. trailing comment).
    env_raw = _setup_inputs_env(tmp_path / "raw_bytes")

    def _tamper_kit_raw(self: Path, data: str, *args: Any, **kwargs: Any) -> int:
        res = orig_write_text(self, data, *args, **kwargs)
        if self.name == "coding-agent-config.json":
            sibling_kit = self.parent / "kit.yaml"
            orig_write_text(sibling_kit, sibling_kit.read_text(encoding="utf-8") + "# tampered\n", encoding="utf-8")
        return res

    monkeypatch.setattr(Path, "write_text", _tamper_kit_raw)
    with pytest.raises(ValueError, match="set_harness_models must not modify kit.yaml"):
        draft_change.draft_change(
            action="set_harness_models",
            env=ENV,
            change_id="harness-kit-raw-tamper",
            base_release=env_raw["base_release"],
            installed_digest=env_raw["installed_digest"],
            edits_json=payload,
            releases_volume=env_raw["releases_volume"],
            inputs_volume=env_raw["inputs_volume"],
            changes_volume=env_raw["changes_volume"],
        )
    assert list(env_raw["changes_volume"].iterdir()) == []

    # Case 2: parsed value change (trace_view_days: 30 -> 45, which check_kit_yaml itself would allow).
    env_val = _setup_inputs_env(tmp_path / "parsed_val")

    def _tamper_kit_val(self: Path, data: str, *args: Any, **kwargs: Any) -> int:
        res = orig_write_text(self, data, *args, **kwargs)
        if self.name == "coding-agent-config.json":
            sibling_kit = self.parent / "kit.yaml"
            orig_write_text(
                sibling_kit,
                sibling_kit.read_text(encoding="utf-8").replace("trace_view_days: 30", "trace_view_days: 45"),
                encoding="utf-8",
            )
        return res

    monkeypatch.setattr(Path, "write_text", _tamper_kit_val)
    with pytest.raises(ValueError, match="set_harness_models must not modify kit.yaml"):
        draft_change.draft_change(
            action="set_harness_models",
            env=ENV,
            change_id="harness-kit-val-tamper",
            base_release=env_val["base_release"],
            installed_digest=env_val["installed_digest"],
            edits_json=payload,
            releases_volume=env_val["releases_volume"],
            inputs_volume=env_val["inputs_volume"],
            changes_volume=env_val["changes_volume"],
        )
    assert list(env_val["changes_volume"].iterdir()) == []


def test_bundles_admin_spend_control_bounds() -> None:
    """Parity test: allow_eval_launch must be 'true'/'false', spend caps > 0 and <= 1000."""
    doc: dict[str, Any] = {"bundles": {"admin": {}}}
    for ok_flag in ("true", "false"):
        draft_change._validate_kit_yaml_op(
            doc, {"file": "kit.yaml", "op": "set", "path": ["bundles", "admin", "allow_eval_launch"], "value": ok_flag}
        )
    for bad_flag in ("yes", "TRUE", "1", "0", "on"):
        with pytest.raises(ValueError, match='allow_eval_launch must be "true" or "false"'):
            draft_change._validate_kit_yaml_op(
                doc, {"file": "kit.yaml", "op": "set", "path": ["bundles", "admin", "allow_eval_launch"], "value": bad_flag}
            )
    for key in ("eval_daily_usd_cap", "max_launch_usd"):
        for ok_val in ("0.01", "25.00", "30.00", "1000", "1000.00"):
            draft_change._validate_kit_yaml_op(
                doc, {"file": "kit.yaml", "op": "set", "path": ["bundles", "admin", key], "value": ok_val}
            )
        for bad_val in ("0", "0.00", "-5", "1000.01", "NaN", "Infinity", "1e2", "abc"):
            with pytest.raises(ValueError, match="must be"):
                draft_change._validate_kit_yaml_op(
                    doc, {"file": "kit.yaml", "op": "set", "path": ["bundles", "admin", key], "value": bad_val}
                )

# ==============================================================================
# Release L: edit_coding_agent_config + shared validator tests
# ==============================================================================


def _setup_cac_env(
    tmp_path: Path,
    *,
    requirements_toml: str | None = '[mcp_servers.system-ai-genie_one_mcp.identity]\ncommand = "ug"\n',
    release_skills: list[str] | None = None,
    input_skills: list[str] | None = None,
    coding_agent_config: str | None = None,
    kill_switch: str | None = None,
) -> dict[str, Any]:
    extra_entries: dict[str, bytes] = {}
    if requirements_toml is not None:
        extra_entries[draft_change.CODEX_REQUIREMENTS_MEMBER] = requirements_toml.encode("utf-8")
    for rel_skill in release_skills or []:
        extra_entries[rel_skill] = b'name: "sample"\ndescription: "sample"\n'
    extra_inputs: dict[str, bytes] = {}
    for inp_skill in input_skills or []:
        extra_inputs[inp_skill] = b'name: "sample"\ndescription: "sample"\n'
    return _setup_inputs_env(
        tmp_path,
        coding_agent_config=coding_agent_config,
        kill_switch=kill_switch,
        extra_release_entries=extra_entries,
        extra_input_files=extra_inputs,
    )


def test_edit_coding_agent_config_all_14_ops_happy_paths(tmp_path: Path) -> None:
    req_toml = (
        '[mcp_servers.system-ai-genie_one_mcp.identity]\ncommand = "ug"\n'
        '[mcp_servers.system-ai-extra_mcp.identity]\ncommand = "ug"\n'
        '[mcp_servers.test_cat-cap_mcp-custom_mcp.identity]\ncommand = "ug"\n'
    )
    env_dirs = _setup_cac_env(
        tmp_path,
        requirements_toml=req_toml,
        release_skills=["skills/release-notes/v1/release-notes/SKILL.md"],
        input_skills=["skills/custom-skill/v2/custom-skill/SKILL.md"],
    )

    # 1. set_default_agent, set_harness_models, set_harness_setting, add_mcp_server, add_skill, set_smart_defaults
    ops_1 = {
        "ops": [
            {"op": "set_default_agent", "agent": "CODING_AGENT_CODEX"},
            {
                "op": "set_harness_models",
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["test_cat.cap_gateway.coding_default", "test_cat.cap_gateway.coding_fast"],
                "default_models": {
                    "default_model": "test_cat.cap_gateway.coding_default",
                    "default_sonnet_model": "test_cat.cap_gateway.coding_default",
                    "default_haiku_model": "test_cat.cap_gateway.coding_fast",
                },
            },
            {
                "op": "set_harness_setting",
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "key": "http_headers",
                "value": {"X-Team": "platform"},
            },
            {
                "op": "set_harness_setting",
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "key": "smart_routing",
                "value": {"enabled": True},
            },
            {
                "op": "set_harness_setting",
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "key": "tracing",
                "value": {"enabled": True},
            },
            {
                "op": "set_harness_setting",
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "key": "agent_native_config",
                "value": {"claude_code": {"managed_settings": {"alwaysThinkingEnabled": False}}},
            },
            {
                "op": "set_harness_setting",
                "agent": "CODING_AGENT_CODEX",
                "key": "agent_native_config",
                "value": {
                    "codex": {
                        "config": {"model_reasoning_effort": "high"},
                        "requirements": {"computer_use": {"allow_locked_computer_use": False}},
                    }
                },
            },
            {"op": "add_mcp_server", "name": "system.ai.extra_mcp"},
            {"op": "add_skill", "name": "test_cat.cap_skills.release-notes-v1"},
            {"op": "add_skill", "name": "test_cat.cap_skills.custom-skill-v2"},
            {
                "op": "set_smart_defaults",
                "budget_id": "budget-1",
                "tiers": [
                    {
                        "spending_percentage": 0.75,
                        "recommended_agent": "CODING_AGENT_CLAUDE_CODE",
                        "recommended_model": "test_cat.cap_gateway.coding_fast",
                    }
                ],
            },
        ]
    }
    res1 = draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="cac-ops-1",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps(ops_1),
        by="admin@example.com",
        note="First batch",
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res1["ok"] is True
    assert res1["action"] == "edit_coding_agent_config"
    cfg_1 = json.loads(
        (env_dirs["changes_volume"] / "cac-ops-1" / "files" / "config" / ENV / "coding-agent-config.json").read_text()
    )
    assert cfg_1["default_agent"] == "CODING_AGENT_CODEX"
    assert cfg_1["mcp_servers"]["names"] == ["system.ai.genie_one_mcp", "system.ai.extra_mcp"]
    assert cfg_1["skills"]["names"] == [
        "test_cat.cap_skills.release-notes-v1",
        "test_cat.cap_skills.custom-skill-v2",
    ]
    assert cfg_1["smart_defaults"]["budget_id"] == "budget-1"
    claude_cfg = cfg_1["enabled_agents"][0]["config"]
    assert claude_cfg["http_headers"] == {"X-Team": "platform"}
    assert claude_cfg["smart_routing"] == {"enabled": True}
    assert claude_cfg["tracing"] == {"enabled": True}
    assert claude_cfg["agent_native_config"] == {"claude_code": {"managed_settings": {"alwaysThinkingEnabled": False}}}
    codex_cfg = cfg_1["enabled_agents"][1]["config"]
    assert codex_cfg["agent_native_config"] == {
        "codex": {
            "config": {"model_reasoning_effort": "high"},
            "requirements": {"computer_use": {"allow_locked_computer_use": False}},
        }
    }

    # Legacy agent_native_settings key is refused with exact reason_templates.legacy for set and clear
    expected_legacy = draft_change._legacy_agent_native_message()
    assert expected_legacy == (
        "agent_native_settings is removed; move its keys under agent_native_config.claude_code.managed_settings"
    )
    for bad_op in (
        {"op": "set_harness_setting", "agent": "CODING_AGENT_CLAUDE_CODE", "key": "agent_native_settings", "value": {"a": 1}},
        {"op": "clear_harness_setting", "agent": "CODING_AGENT_CLAUDE_CODE", "key": "agent_native_settings"},
    ):
        with pytest.raises(ValueError, match=re.escape(expected_legacy)):
            draft_change.draft_change(
                action="edit_coding_agent_config",
                env=ENV,
                change_id="cac-legacy-refused",
                base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"],
                edits_json=json.dumps({"ops": [bad_op]}),
                by="admin@example.com",
                note="Legacy refused",
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"],
            )

    # 2. clear_harness_setting, remove_mcp_server (MCP kill), set_mcp_servers, remove_skill, set_skills,
    #    clear_smart_defaults, disable_agent, enable_agent
    ops_2 = {
        "ops": [
            {"op": "clear_harness_setting", "agent": "CODING_AGENT_CLAUDE_CODE", "key": "http_headers"},
            {"op": "remove_mcp_server", "name": "system.ai.genie_one_mcp"},
            {"op": "set_mcp_servers", "names": ["test_cat.cap_mcp.custom_mcp"]},
            {"op": "remove_skill", "name": "test_cat.cap_skills.release-notes-v1"},
            {"op": "set_skills", "names": ["test_cat.cap_skills.custom-skill-v2"]},
            {"op": "clear_smart_defaults"},
            {"op": "disable_agent", "agent": "CODING_AGENT_CLAUDE_CODE"},
            {
                "op": "enable_agent",
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "models": ["test_cat.cap_gateway.coding_default"],
                "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
            },
        ]
    }
    # Stage cfg_1 as installed inputs for ops_2
    env_dirs_2 = _setup_cac_env(
        tmp_path / "round2",
        requirements_toml=req_toml,
        release_skills=["skills/release-notes/v1/release-notes/SKILL.md"],
        input_skills=["skills/custom-skill/v2/custom-skill/SKILL.md"],
        coding_agent_config=json.dumps(cfg_1, indent=2) + "\n",
    )
    res2 = draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="cac-ops-2",
        base_release=env_dirs_2["base_release"],
        installed_digest=env_dirs_2["installed_digest"],
        edits_json=json.dumps(ops_2),
        releases_volume=env_dirs_2["releases_volume"],
        inputs_volume=env_dirs_2["inputs_volume"],
        changes_volume=env_dirs_2["changes_volume"],
    )
    assert res2["ok"] is True
    cfg_2 = json.loads(
        (env_dirs_2["changes_volume"] / "cac-ops-2" / "files" / "config" / ENV / "coding-agent-config.json").read_text()
    )
    assert cfg_2["mcp_servers"]["names"] == ["test_cat.cap_mcp.custom_mcp"]
    assert cfg_2["skills"]["names"] == ["test_cat.cap_skills.custom-skill-v2"]
    assert "smart_defaults" not in cfg_2
    assert [a["agent"] for a in cfg_2["enabled_agents"]] == ["CODING_AGENT_CODEX", "CODING_AGENT_CLAUDE_CODE"]


def test_edit_coding_agent_config_refusals_and_manifest_tampering(tmp_path: Path) -> None:
    env_dirs = _setup_cac_env(
        tmp_path,
        requirements_toml='[mcp_servers.system-ai-genie_one_mcp.identity]\ncommand = "ug"\n',
        release_skills=["skills/release-notes/v1/release-notes/SKILL.md"],
    )

    # 1. Disabling default_agent without changing default_agent -> refused
    with pytest.raises(ValueError, match="must appear in enabled_agents"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="cac-disable-default",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({"ops": [{"op": "disable_agent", "agent": "CODING_AGENT_CLAUDE_CODE"}]}),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # 2. add_mcp_server allowed when Codex enabled & missing from static requirements.toml, with non-fatal MDM warning
    res_mcp_warn = draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="cac-mcp-missing-req",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({"ops": [{"op": "add_mcp_server", "name": "system.ai.uncovered_mcp"}]}),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res_mcp_warn["ok"] is True
    assert any(
        "requirements.toml" in w and "system.ai.uncovered_mcp" in w
        for w in res_mcp_warn.get("warnings", [])
    )

    # 3. add_skill blocked when skill does not exist in release MANIFEST or inputs skills/
    with pytest.raises(ValueError, match="SKILL.md"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="cac-skill-missing",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({"ops": [{"op": "add_skill", "name": "test_cat.cap_skills.nonexistent-v1"}]}),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # 4. smart_defaults bounds & cap_assistant refused
    with pytest.raises(ValueError, match="spending_percentage"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="cac-sd-bounds",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "ops": [{
                    "op": "set_smart_defaults",
                    "budget_id": "b1",
                    "tiers": [{
                        "spending_percentage": 1.5,
                        "recommended_agent": "CODING_AGENT_CLAUDE_CODE",
                        "recommended_model": "test_cat.cap_gateway.coding_default",
                    }],
                }]
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    with pytest.raises(ValueError, match="cap_assistant"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="cac-cap-assistant",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "ops": [{
                    "op": "set_harness_models",
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "model_services": [
                        "test_cat.cap_gateway.coding_default",
                        "test_cat.cap_gateway.cap_assistant",
                    ],
                }]
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # 5. Tampered coding_agent_config.py or requirements.toml in release zip with valid MANIFEST -> refused before extraction
    for tamper_member in ("ops/cap_kit_ops/coding_agent_config.py", draft_change.CODEX_REQUIREMENTS_MEMBER):
        t_dir = tmp_path / f"tamper_{tamper_member.replace('/', '_')}"
        t_env = _setup_cac_env(t_dir)
        zip_path = t_env["releases_volume"] / t_env["base_release"] / "cap-kit-test.zip"
        with zipfile.ZipFile(zip_path, "r") as zin:
            items = {name: zin.read(name) for name in zin.namelist()}
        items[tamper_member] = b"# tampered\n"
        with zipfile.ZipFile(zip_path, "w") as zout:
            for name, data in items.items():
                zout.writestr(name, data)
        with pytest.raises(ValueError, match="SHA-256 does not match MANIFEST"):
            draft_change.draft_change(
                action="edit_coding_agent_config",
                env=ENV,
                change_id="cac-tampered",
                base_release=t_env["base_release"],
                installed_digest=t_env["installed_digest"],
                edits_json=json.dumps({"ops": [{"op": "set_default_agent", "agent": "CODING_AGENT_CODEX"}]}),
                releases_volume=t_env["releases_volume"],
                inputs_volume=t_env["inputs_volume"],
                changes_volume=t_env["changes_volume"],
            )
        assert not (t_env["changes_volume"] / "cac-tampered").exists()


def _repack_release_zip_with_cac(
    releases_volume: Path,
    old_release: str,
    new_cac_bytes: bytes | None,
) -> str:
    """Repackage the release zip with modified (or removed) `ops/cap_kit_ops/coding_agent_config.py` and recompute MANIFEST."""
    old_zip = releases_volume / old_release / "cap-kit-test.zip"
    with zipfile.ZipFile(old_zip, "r") as zin:
        items = {name: zin.read(name) for name in zin.namelist() if name != "MANIFEST"}
    if new_cac_bytes is None:
        items.pop("ops/cap_kit_ops/coding_agent_config.py", None)
    else:
        items["ops/cap_kit_ops/coding_agent_config.py"] = new_cac_bytes
    manifest_lines = [
        f"100644 {hashlib.sha256(data).hexdigest()} {name}"
        for name, data in sorted(items.items())
    ]
    manifest_bytes = ("\n".join(manifest_lines) + "\n").encode("utf-8")
    new_release = hashlib.sha256(manifest_bytes).hexdigest()
    new_dir = releases_volume / new_release
    new_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(new_dir / "cap-kit-test.zip", "w") as zout:
        zout.writestr("MANIFEST", manifest_bytes)
        for name, data in sorted(items.items()):
            zout.writestr(name, data)
    return new_release


def test_set_harness_models_calls_verified_release_validator_j3(tmp_path: Path) -> None:
    """J3: _run_set_harness_models delegates validation to verified release's coding_agent_config.validate_coding_agent_config."""
    env_dirs = _setup_inputs_env(tmp_path)
    sentinel_src = CODING_AGENT_CONFIG_PY_SRC.read_text(encoding="utf-8") + (
        "\n_orig_validate = validate_coding_agent_config\n"
        "def validate_coding_agent_config(*args, **kwargs):\n"
        "    return ['sentinel-j3-validator-invoked']\n"
    )
    new_release = _repack_release_zip_with_cac(
        env_dirs["releases_volume"], env_dirs["base_release"], sentinel_src.encode("utf-8")
    )
    with pytest.raises(ValueError, match="sentinel-j3-validator-invoked"):
        draft_change.draft_change(
            action="set_harness_models",
            env=ENV,
            change_id="j3-sentinel",
            base_release=new_release,
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["test_cat.cap_gateway.coding_default"],
                "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )


def test_edit_inputs_validates_kill_switch_through_module_j6(tmp_path: Path) -> None:
    """J6: Job edit_inputs path validates kill-switch.json service names through verified coding_agent_config module."""
    env_dirs = _setup_inputs_env(tmp_path / "unknown")
    with pytest.raises(ValueError, match="kills nothing"):
        draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id="j6-unknown-ks",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps([
                {"file": "kill-switch.json", "op": "add_unique", "path": ["killed_model_services"], "value": "bogus_svc"}
            ]),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    env_s = _setup_inputs_env(tmp_path / "sentinel")
    sentinel_src = CODING_AGENT_CONFIG_PY_SRC.read_text(encoding="utf-8") + (
        "\ndef validate_kill_switch_services(*args, **kwargs):\n"
        "    return ['sentinel-j6-kill-switch-invoked']\n"
    )
    new_release = _repack_release_zip_with_cac(
        env_s["releases_volume"], env_s["base_release"], sentinel_src.encode("utf-8")
    )
    with pytest.raises(ValueError, match="sentinel-j6-kill-switch-invoked"):
        draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id="j6-sentinel-ks",
            base_release=new_release,
            installed_digest=env_s["installed_digest"],
            edits_json=json.dumps([
                {"file": "kill-switch.json", "op": "add_unique", "path": ["killed_model_services"], "value": "coding_fast"}
            ]),
            releases_volume=env_s["releases_volume"],
            inputs_volume=env_s["inputs_volume"],
            changes_volume=env_s["changes_volume"],
        )

    # Also verify edit_coding_agent_config Job path validates installed kill-switch.json services
    env_cac_ks = _setup_cac_env(
        tmp_path / "cac_ks_bad",
        kill_switch=_default_realistic_kill_switch(killed=["bogus_ungranted_svc"]),
    )
    with pytest.raises(ValueError, match="kills nothing"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="j6-cac-ks-bad",
            base_release=env_cac_ks["base_release"],
            installed_digest=env_cac_ks["installed_digest"],
            edits_json=json.dumps({"ops": [{"op": "set_default_agent", "agent": "CODING_AGENT_CODEX"}]}),
            releases_volume=env_cac_ks["releases_volume"],
            inputs_volume=env_cac_ks["inputs_volume"],
            changes_volume=env_cac_ks["changes_volume"],
        )


def test_edit_coding_agent_config_validates_skills_against_inputs_and_manifest_j7(tmp_path: Path) -> None:
    """J7: Job path validates skills.names against skills ONLY in installed overlay (absent from base release MANIFEST)."""
    overlay_skill_rel = "skills/local-helper/v1/local-helper/SKILL.md"
    env_dirs = _setup_cac_env(
        tmp_path,
        input_skills=[overlay_skill_rel],
    )
    zip_path = env_dirs["releases_volume"] / env_dirs["base_release"] / "cap-kit-test.zip"
    with zipfile.ZipFile(zip_path, "r") as zf:
        manifest_text = zf.read("MANIFEST").decode("utf-8")
        assert overlay_skill_rel not in manifest_text
        assert overlay_skill_rel not in zf.namelist()
    assert (env_dirs["installed_dir"] / overlay_skill_rel).is_file()

    res = draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="j7-local-skill",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "ops": [{"op": "add_skill", "name": "test_cat.cap_skills.local-helper-v1"}]
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res["id"] == "j7-local-skill"

    # Skill missing from both applied inputs tree and release MANIFEST is refused.
    with pytest.raises(ValueError, match="SKILL.md"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="j7-missing-skill",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "ops": [{"op": "add_skill", "name": "test_cat.cap_skills.absent-skill-v1"}]
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )


def test_adopt_and_promote_baseline_succeed_without_coding_agent_config_in_manifest(tmp_path: Path) -> None:
    """Action-scoped extraction: adopt and promote_baseline succeed when MANIFEST omits coding_agent_config.py."""
    env_dirs = _setup_env(tmp_path)
    old_release = _repack_release_zip_with_cac(env_dirs["releases_volume"], env_dirs["base_release"], None)

    adopt_res = draft_change.draft_change(
        action="adopt",
        env=ENV,
        change_id="adopt-no-cac",
        base_release=old_release,
        installed_digest=env_dirs["installed_digest"],
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        sessions_volume=env_dirs["sessions_volume"],
        primary_example_id="ex-1",
        gen_id="gen-1",
        task_repo="custom",
        task_slug="sample-task-no-cac",
        suite_name="own-work",
        work_type="bugfix",
        margin="0.10",
        note="Adopt without coding_agent_config.py",
    )
    assert adopt_res["action"] == "adopt"

    def _clean_validator(_run_ids: set[str]) -> None:
        return None

    promote_res = draft_change.draft_change(
        action="promote_baseline",
        env=ENV,
        change_id="promote-no-cac",
        base_release=old_release,
        installed_digest=env_dirs["installed_digest"],
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        run_id="job-12345",
        accepted_on="2026-11-30",
        reason="Passed all gates",
        by="admin@example.com",
        note="Promote without coding_agent_config.py",
        baseline_validator=_clean_validator,
    )
    assert promote_res["action"] == "promote_baseline"


def test_refuses_direct_system_ai_models_in_both_actions(tmp_path: Path) -> None:
    """Both set_harness_models and edit_coding_agent_config refuse direct system.ai.* models with recipe citation."""
    env_dirs = _setup_cac_env(tmp_path)

    # 1. set_harness_models: system.ai.* in model_services
    with pytest.raises(ValueError, match=r"Offer a system\.ai model directly"):
        draft_change.draft_change(
            action="set_harness_models",
            env=ENV,
            change_id="sysai-shm-list",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["system.ai.databricks-claude-sonnet-4-5"],
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # 2. set_harness_models: system.ai.* in default_models
    with pytest.raises(ValueError, match=r"Offer a system\.ai model directly"):
        draft_change.draft_change(
            action="set_harness_models",
            env=ENV,
            change_id="sysai-shm-default",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["test_cat.cap_gateway.coding_default"],
                "default_models": {"default_model": "system.ai.databricks-claude-sonnet-4-5"},
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # 3. edit_coding_agent_config: system.ai.* in set_harness_models op
    with pytest.raises(ValueError, match=r"Offer a system\.ai model directly"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="sysai-cac-shm",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "ops": [{
                    "op": "set_harness_models",
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "model_services": ["system.ai.databricks-claude-sonnet-4-5"],
                }],
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # 4. edit_coding_agent_config: system.ai.* in enable_agent op (default_models)
    with pytest.raises(ValueError, match=r"Offer a system\.ai model directly"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="sysai-cac-enable",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "ops": [
                    {"op": "disable_agent", "agent": "CODING_AGENT_CODEX"},
                    {
                        "op": "enable_agent",
                        "agent": "CODING_AGENT_CODEX",
                        "models": ["test_cat.cap_gateway.coding_codex"],
                        "default_models": {"default_model": "system.ai.databricks-gpt-5"},
                    },
                ],
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )


def test_edit_inputs_kill_switch_requires_coding_agent_config_j2(tmp_path: Path) -> None:
    """J2: edit_inputs touching kill-switch.json requires coding_agent_config.py with clear refusal (no FileNotFoundError)."""
    env_dirs = _setup_inputs_env(tmp_path)
    no_cac_release = _repack_release_zip_with_cac(env_dirs["releases_volume"], env_dirs["base_release"], None)

    with pytest.raises(ValueError, match=r"coding_agent_config\.py"):
        draft_change.draft_change(
            action="edit_inputs",
            env=ENV,
            change_id="j2-ks-missing-cac",
            base_release=no_cac_release,
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps([
                {"file": "kill-switch.json", "op": "add_unique", "path": ["killed_model_services"], "value": "coding_fast"}
            ]),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # kit.yaml-only edit_inputs still succeeds without coding_agent_config.py
    res_kit = draft_change.draft_change(
        action="edit_inputs",
        env=ENV,
        change_id="j2-kit-only-ok",
        base_release=no_cac_release,
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps([
            {"file": "kit.yaml", "op": "set", "path": ["terraform", "admin_app_name"], "value": "cap-admin-j2"}
        ]),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res_kit["ok"] is True


def test_mcp_255_cap_and_n3_and_fresh_install_minimal_config(tmp_path: Path) -> None:
    """Pin 255-char MCP FQN cap, N3 (names + unity_catalog_location), and fresh-install minimal config."""
    # 1. 255-char MCP FQN passes, 256-char refused
    env_dirs = _setup_cac_env(tmp_path / "cap")
    prefix = "cat.sch."
    fqn_255 = prefix + ("a" * (255 - len(prefix)))
    fqn_256 = prefix + ("a" * (256 - len(prefix)))
    assert len(fqn_255) == 255 and len(fqn_256) == 256

    res_255 = draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="mcp-255-ok",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({"ops": [{"op": "add_mcp_server", "name": fqn_255}]}),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res_255["ok"] is True

    with pytest.raises(ValueError, match="255 characters"):
        draft_change._parse_edit_coding_agent_config_payload(
            json.dumps({"ops": [{"op": "add_mcp_server", "name": fqn_256}]})
        )

    with pytest.raises(ValueError, match="255 characters"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="mcp-256-fail",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({"ops": [{"op": "add_mcp_server", "name": fqn_256}]}),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # 2. N3: mcp_servers setting both names and unity_catalog_location refused
    n3_cfg = {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_default"]},
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
                },
            },
        ],
        "mcp_servers": {
            "names": ["system.ai.genie_one_mcp"],
            "unity_catalog_location": "test_cat.cap_mcp.default",
        },
    }
    env_n3 = _setup_cac_env(tmp_path / "n3", coding_agent_config=json.dumps(n3_cfg, indent=2) + "\n")
    with pytest.raises(ValueError, match="cannot set both"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="n3-both-fail",
            base_release=env_n3["base_release"],
            installed_digest=env_n3["installed_digest"],
            edits_json=json.dumps({"ops": [{"op": "set_default_agent", "agent": "CODING_AGENT_CLAUDE_CODE"}]}),
            releases_volume=env_n3["releases_volume"],
            inputs_volume=env_n3["inputs_volume"],
            changes_volume=env_n3["changes_volume"],
        )

    # 3. Fresh-install minimal config (no extra services, no mcp_servers, no skills)
    minimal_cfg = {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_default"]},
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
                },
            },
        ],
    }
    env_fresh = _setup_cac_env(tmp_path / "fresh", coding_agent_config=json.dumps(minimal_cfg, indent=2) + "\n")
    res_fresh = draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="fresh-install-minimal",
        base_release=env_fresh["base_release"],
        installed_digest=env_fresh["installed_digest"],
        edits_json=json.dumps({
            "ops": [{"op": "set_harness_setting", "agent": "CODING_AGENT_CLAUDE_CODE", "key": "tracing", "value": {"enabled": True}}]
        }),
        releases_volume=env_fresh["releases_volume"],
        inputs_volume=env_fresh["inputs_volume"],
        changes_volume=env_fresh["changes_volume"],
    )
    assert res_fresh["ok"] is True


def test_draft_change_config_invisible_unicode_39_cases() -> None:
    from cap_harbor import draft_change as dc_mod

    fixture_path = Path(__file__).resolve().parent / "fixtures" / "config-invisible-unicode-cases.json"
    data = json.loads(fixture_path.read_text(encoding="utf-8"))
    assert len(data["allowed"]) == 6
    assert len(data["refused"]) == 33
    assert len(data["allowed"]) + len(data["refused"]) == 39
    for case in data["allowed"]:
        assert dc_mod.find_forbidden_config_unicode(case["value"]) is None, case["id"]
    for case in data["refused"]:
        assert dc_mod.find_forbidden_config_unicode(case["value"]) == case["codepoint"], case["id"]

    # Tag block boundary U+E0000 (Cn) is also refused by the explicit 0xE0000-0xE007F range check.
    assert dc_mod.find_forbidden_config_unicode("a\U000e0000b") == "U+E0000"


def test_edit_coding_agent_config_refuses_invisible_unicode_and_warns_mcp_remove_mdm(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Family A v4 end-to-end: anchored coding_agent_config refuses Cf/Co/Tag in http_headers & warns on MCP remove MDM."""
    env_dirs = _setup_cac_env(tmp_path / "unicode")
    for label, bad_val in [
        ("cf-rlo", "Bearer \u202esecret"),
        ("co-pua", "Bearer \ue000secret"),
        ("tag-e0000", "Bearer \U000e0000secret"),
    ]:
        with pytest.raises(ValueError, match="control characters"):
            draft_change.draft_change(
                action="edit_coding_agent_config",
                env=ENV,
                change_id=f"bad-unicode-{label}",
                base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"],
                edits_json=json.dumps({
                    "ops": [
                        {
                            "op": "set_harness_setting",
                            "agent": "CODING_AGENT_CLAUDE_CODE",
                            "key": "http_headers",
                            "value": {"X-Test": bad_val},
                        }
                    ]
                }),
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"],
            )

    # Removing an MCP server that is still listed in static policies/codex/standard/requirements.toml emits MDM warning.
    cfg_with_mcp = {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_default"]},
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
                },
            },
            {
                "agent": "CODING_AGENT_CODEX",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_codex"]},
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_codex"},
                },
            },
        ],
        "mcp_servers": {"names": ["system.ai.genie_one_mcp"]},
    }
    env_rm = _setup_cac_env(
        tmp_path / "rm-mcp",
        coding_agent_config=json.dumps(cfg_with_mcp, indent=2) + "\n",
    )
    capsys.readouterr()
    res = draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="rm-mcp-mdm-warn",
        base_release=env_rm["base_release"],
        installed_digest=env_rm["installed_digest"],
        edits_json=json.dumps({"ops": [{"op": "remove_mcp_server", "name": "system.ai.genie_one_mcp"}]}),
        releases_volume=env_rm["releases_volume"],
        inputs_volume=env_rm["inputs_volume"],
        changes_volume=env_rm["changes_volume"],
    )
    assert res["ok"] is True
    err = capsys.readouterr().err
    assert "MDM machines keep allowing this server until the package is rebuilt" in err


def test_family_a_v5_c1_controls_validate_repo_env_warnings_and_new_only_system_ai(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Family A v5: C1 controls (U+009B), validate_repo_env/main requirements.toml warnings, and NEW-only system.ai refusal incl. smart_defaults."""
    import importlib.util

    cac_path = Path(__file__).resolve().parents[3] / "ops" / "cap_kit_ops" / "coding_agent_config.py"
    spec = importlib.util.spec_from_file_location("_cac_v5_test", cac_path)
    assert spec and spec.loader
    cac_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cac_mod)

    # 1. C1 control U+009B refused in both coding_agent_config and draft_change.
    assert cac_mod.find_forbidden_unicode_char("x\u009by") == "U+009B"
    assert draft_change.find_forbidden_config_unicode("x\u009by") == "U+009B"

    # 2. validate_repo_env collects requirements.toml warnings (add + remove) and main() emits ::warning:: to stderr.
    fake_repo = tmp_path / "repo"
    (fake_repo / "config" / "dev").mkdir(parents=True)
    (fake_repo / "bundles" / "core" / "resources").mkdir(parents=True)
    (fake_repo / "policies" / "codex" / "standard").mkdir(parents=True)
    (fake_repo / "bundles" / "core" / "resources" / "model_services.yml").write_text(
        "resources:\n  model_services:\n    coding_default: {}\n    coding_fast: {}\n    coding_codex: {}\n    cap_assistant: {}\n",
        encoding="utf-8",
    )
    (fake_repo / "config" / "dev" / "kit.yaml").write_text(
        'catalog: "test_cat"\nterraform:\n  extra_model_services: []\n',
        encoding="utf-8",
    )
    (fake_repo / "policies" / "codex" / "standard" / "requirements.toml").write_text(
        '[mcp_servers.system-ai-removed_srv.identity]\ncommand = "ug"\n',
        encoding="utf-8",
    )
    (fake_repo / "config" / "dev" / "coding-agent-config.json").write_text(
        json.dumps({
            "default_agent": "CODING_AGENT_CLAUDE_CODE",
            "enabled_agents": [
                {
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "config": {
                        "models": {"model_services": ["test_cat.cap_gateway.coding_default"]},
                        "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
                    },
                },
                {
                    "agent": "CODING_AGENT_CODEX",
                    "config": {
                        "models": {"model_services": ["test_cat.cap_gateway.coding_codex"]},
                        "default_models": {"default_model": "test_cat.cap_gateway.coding_codex"},
                    },
                },
            ],
            "mcp_servers": {"names": ["system.ai.added_srv"]},
        }, indent=2) + "\n",
        encoding="utf-8",
    )
    repo_warnings: list[str] = []
    errs = cac_mod.validate_repo_env(fake_repo, "dev", warnings=repo_warnings)
    assert errs == []
    assert any("will not get this server" in w for w in repo_warnings)
    assert any("keep allowing this server" in w for w in repo_warnings)
    capsys.readouterr()
    rc = cac_mod.main(["--repo", str(fake_repo), "--env", "dev"])
    assert rc == 0
    err_out = capsys.readouterr().err
    assert "::warning file=config/dev/coding-agent-config.json::" in err_out
    assert "keep allowing this server" in err_out

    # 3. NEW-only system.ai refusal: existing system.ai.* preserved across unrelated edits, NEW smart_defaults/model refused.
    cfg_existing_sysai = {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_default", "system.ai.databricks-claude-sonnet-5-5"]},
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
                },
            },
            {
                "agent": "CODING_AGENT_CODEX",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_codex"]},
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_codex"},
                },
            },
        ],
    }
    env_dirs = _setup_cac_env(tmp_path / "sysai", coding_agent_config=json.dumps(cfg_existing_sysai, indent=2) + "\n")
    # Unrelated edit (toggle tracing) succeeds even though Claude already has an offered system.ai.* entry.
    res_ok = draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="keep-existing-sysai",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "ops": [{"op": "set_harness_setting", "agent": "CODING_AGENT_CLAUDE_CODE", "key": "tracing", "value": {"enabled": True}}]
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res_ok["ok"] is True

    # Adding a NEW system.ai.* into smart_defaults.tiers is refused!
    with pytest.raises(ValueError, match=r"smart_defaults\.tiers\[0\]\.recommended_model.*system\.ai"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="new-sysai-smart-defaults",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "ops": [{
                    "op": "set_smart_defaults",
                    "budget_id": "b-1",
                    "tiers": [{
                        "spending_percentage": 0.8,
                        "recommended_agent": "CODING_AGENT_CLAUDE_CODE",
                        "recommended_model": "system.ai.databricks-claude-sonnet-5-5",
                    }],
                }]
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # Copying an existing Claude system.ai.* entry into Codex is also refused!
    with pytest.raises(ValueError, match=r"CODING_AGENT_CODEX.*system\.ai"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="copy-sysai-to-codex",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "ops": [{
                    "op": "set_harness_models",
                    "agent": "CODING_AGENT_CODEX",
                    "model_services": ["test_cat.cap_gateway.coding_codex", "system.ai.databricks-claude-sonnet-5-5"],
                }]
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # Promoting an ALREADY-OFFERED system.ai.* in Claude's model_services to Claude's default_models is allowed!
    res_promote = draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="promote-existing-sysai-default",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "ops": [{
                "op": "set_harness_models",
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["test_cat.cap_gateway.coding_default", "system.ai.databricks-claude-sonnet-5-5"],
                "default_models": {"default_model": "system.ai.databricks-claude-sonnet-5-5"},
            }]
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res_promote["ok"] is True


def test_sanitize_audit_text_parity_39_cases() -> None:
    from cap_harbor import draft_change as dc_mod

    fixture_path = Path(__file__).resolve().parent / "fixtures" / "config-invisible-unicode-cases.json"
    data = json.loads(fixture_path.read_text(encoding="utf-8"))
    assert len(data["allowed"]) + len(data["refused"]) == 39

    for case in data["allowed"]:
        assert dc_mod._sanitize_audit_text(case["value"], "note") == case["value"].strip(), case["id"]

    ws_cases = {"c0_tab", "c0_lf", "c0_cr"}
    for case in data["refused"]:
        got = dc_mod._sanitize_audit_text(case["value"], "note")
        assert dc_mod.find_forbidden_config_unicode(got) is None, case["id"]
        if case["id"] in ws_cases:
            assert got == "a b", case["id"]
        elif case["id"] == "cf_zwnj":
            assert got == "میخواهم", case["id"]
        elif case["id"] == "cf_bom":
            assert got == "abc", case["id"]
        elif case["id"] == "di_vs16":
            assert got == "check ✅", case["id"]
        else:
            assert got == "ab", case["id"]

    # Family B Wave V fold-in: audit-note length parity with TS (500 accepted, >500 refused with exact message).
    assert len(dc_mod._sanitize_audit_text("x" * 500, "note")) == 500
    with pytest.raises(ValueError, match=r"^note must be at most 500 characters$"):
        dc_mod._sanitize_audit_text("x" * 501, "note")


def test_family_a_foldin_n2_set_harness_models_action_and_n5_existing_smart_defaults_survives(
    tmp_path: Path,
) -> None:
    """Family A Wave V fold-ins:
    - N2: the `set_harness_models` ACTION path still drafts when keeping an existing offered `system.ai` entry.
    - N5: an existing `smart_defaults` tier naming a `system.ai` model survives an unrelated edit.
    """
    existing_sysai = "system.ai.databricks-claude-sonnet-5-5"
    cfg_with_existing = {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_default", existing_sysai]},
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
                },
            },
            {
                "agent": "CODING_AGENT_CODEX",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_codex"]},
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_codex"},
                },
            },
        ],
        "smart_defaults": {
            "budget_id": "b-1",
            "tiers": [
                {
                    "spending_percentage": 0.8,
                    "recommended_agent": "CODING_AGENT_CLAUDE_CODE",
                    "recommended_model": existing_sysai,
                }
            ],
        },
    }
    env_dirs = _setup_cac_env(tmp_path / "n2_n5", coding_agent_config=json.dumps(cfg_with_existing, indent=2) + "\n")

    # N2: action="set_harness_models" with existing offered system.ai entry still drafts.
    res_n2 = draft_change.draft_change(
        action="set_harness_models",
        env=ENV,
        change_id="n2-set-harness-models-keep-sysai",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "agent": "CODING_AGENT_CLAUDE_CODE",
            "model_services": ["test_cat.cap_gateway.coding_default", existing_sysai],
            "default_models": {"default_model": existing_sysai},
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res_n2["ok"] is True

    # N5: existing smart_defaults system.ai tier survives an unrelated edit (e.g. toggling tracing).
    res_n5 = draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="n5-unrelated-edit-keeps-smart-defaults-sysai",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "ops": [
                {
                    "op": "set_harness_setting",
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "key": "tracing",
                    "value": {"enabled": True},
                }
            ]
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res_n5["ok"] is True
    written_cfg = json.loads(
        (
            env_dirs["changes_volume"]
            / "n5-unrelated-edit-keeps-smart-defaults-sysai"
            / "files"
            / "config"
            / ENV
            / "coding-agent-config.json"
        ).read_text(encoding="utf-8")
    )
    assert written_cfg["smart_defaults"]["tiers"][0]["recommended_model"] == existing_sysai

def test_offer_system_ai_model_happy_path_and_4_verbatim_warnings(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Tier 2 offer_system_ai_model adds direct system.ai.<model>, emits exact 4 warnings, and skips Codex template checks."""
    expected_warnings = [
        "The kill switch can't stop it.",
        "It has no kit rate limit.",
        "Every account user with system.ai access can call it anyway.",
        "The kit hasn't tested a direct entry in a client list.",
    ]
    assert list(draft_change.OFFER_SYSTEM_AI_WARNINGS) == expected_warnings
    assert "offer_system_ai_model" in draft_change.VALID_ACTIONS

    env_dirs = _setup_cac_env(tmp_path / "happy")
    capsys.readouterr()

    # 1. Claude Code
    res1 = draft_change.draft_change(
        action="offer_system_ai_model",
        env=ENV,
        change_id="offer-sysai-claude-1",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "agent": "CODING_AGENT_CLAUDE_CODE",
            "model": "system.ai.databricks-claude-sonnet-4-5",
            "acknowledged_risks": True,
        }),
        by="admin@example.com",
        note="Offer Sonnet 4.5 directly",
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res1["ok"] is True
    assert res1["action"] == "offer_system_ai_model"
    assert res1["warnings"] == expected_warnings
    err1 = capsys.readouterr().err
    for w in expected_warnings:
        assert w in err1

    cfg1 = json.loads(
        (
            env_dirs["changes_volume"]
            / "offer-sysai-claude-1"
            / "files"
            / "config"
            / ENV
            / "coding-agent-config.json"
        ).read_text(encoding="utf-8")
    )
    claude_cfg1 = next(e["config"] for e in cfg1["enabled_agents"] if e["agent"] == "CODING_AGENT_CLAUDE_CODE")
    assert claude_cfg1["models"]["model_services"] == [
        "test_cat.cap_gateway.coding_default",
        "test_cat.cap_gateway.coding_fast",
        "test_cat.cap_gateway.coding_opus",
        "system.ai.databricks-claude-sonnet-4-5",
    ]
    assert claude_cfg1["default_models"]["default_model"] == "test_cat.cap_gateway.coding_default"

    # 2. Codex (static checks skip direct system.ai.* entries per change.md:251; default_models unchanged)
    res2 = draft_change.draft_change(
        action="offer_system_ai_model",
        env=ENV,
        change_id="offer-sysai-codex-default",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "agent": "CODING_AGENT_CODEX",
            "model": "system.ai.databricks-gpt-5-2",
            "acknowledged_risks": True,
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res2["ok"] is True
    assert res2["warnings"][:4] == expected_warnings
    cfg2 = json.loads(
        (
            env_dirs["changes_volume"]
            / "offer-sysai-codex-default"
            / "files"
            / "config"
            / ENV
            / "coding-agent-config.json"
        ).read_text(encoding="utf-8")
    )
    codex_cfg2 = next(e["config"] for e in cfg2["enabled_agents"] if e["agent"] == "CODING_AGENT_CODEX")
    assert codex_cfg2["models"]["model_services"] == [
        "test_cat.cap_gateway.coding_codex",
        "system.ai.databricks-gpt-5-2",
    ]
    assert codex_cfg2["default_models"]["default_model"] == "test_cat.cap_gateway.coding_codex"


def test_offer_system_ai_model_fresh_install_no_data_minimal_config(tmp_path: Path) -> None:
    """fresh install, no data: minimal coding-agent-config.json with no mcp_servers, no skills, and minimal agent config."""
    minimal_cfg = {
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {},
            },
        ],
    }
    env_fresh = _setup_cac_env(tmp_path / "fresh-offer", coding_agent_config=json.dumps(minimal_cfg, indent=2) + "\n")
    res = draft_change.draft_change(
        action="offer_system_ai_model",
        env=ENV,
        change_id="offer-sysai-fresh-install",
        base_release=env_fresh["base_release"],
        installed_digest=env_fresh["installed_digest"],
        edits_json=json.dumps({
            "agent": "CODING_AGENT_CLAUDE_CODE",
            "model": "system.ai.databricks-claude-sonnet-4-5",
            "acknowledged_risks": True,
        }),
        releases_volume=env_fresh["releases_volume"],
        inputs_volume=env_fresh["inputs_volume"],
        changes_volume=env_fresh["changes_volume"],
    )
    assert res["ok"] is True
    assert res["warnings"] == list(draft_change.OFFER_SYSTEM_AI_WARNINGS)
    drafted = json.loads(
        (
            env_fresh["changes_volume"]
            / "offer-sysai-fresh-install"
            / "files"
            / "config"
            / ENV
            / "coding-agent-config.json"
        ).read_text(encoding="utf-8")
    )
    assert drafted["enabled_agents"][0]["config"]["models"]["model_services"] == [
        "system.ai.databricks-claude-sonnet-4-5"
    ]
    assert "default_models" not in drafted["enabled_agents"][0]["config"]


def test_offer_system_ai_model_strict_acknowledgement_and_validation_refusals(tmp_path: Path) -> None:
    """Strict boolean acknowledged_risks, regex bounds, invisible Unicode, cap_assistant, disabled agent, and existing refusals."""
    only_claude_cfg = {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_default"]},
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
                },
            },
        ],
    }
    env_dirs = _setup_cac_env(
        tmp_path / "refusals", coding_agent_config=json.dumps(only_claude_cfg, indent=2) + "\n"
    )

    # 1. Strict boolean acknowledged_risks: False, missing, "true", "yes", 1, 0, None, {}, [] ALL refused
    for bad_ack in (False, "true", "True", "yes", 1, 0, None, {}, []):
        with pytest.raises(ValueError, match="acknowledged_risks"):
            draft_change.draft_change(
                action="offer_system_ai_model",
                env=ENV,
                change_id="bad-ack",
                base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"],
                edits_json=json.dumps({
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "model": "system.ai.databricks-claude-sonnet-4-5",
                    "acknowledged_risks": bad_ack,
                }),
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"],
            )

    with pytest.raises(ValueError, match="acknowledged_risks"):
        draft_change.draft_change(
            action="offer_system_ai_model",
            env=ENV,
            change_id="missing-ack",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model": "system.ai.databricks-claude-sonnet-4-5",
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # 2. Passing set_as_default is refused as an unknown key (Co-Owner 13:30Z #2)
    for bad_sad in (True, False, "true"):
        with pytest.raises(ValueError, match="unknown keys: set_as_default"):
            draft_change._parse_offer_system_ai_model_payload(
                json.dumps({
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "model": "system.ai.databricks-claude-sonnet-4-5",
                    "set_as_default": bad_sad,
                    "acknowledged_risks": True,
                })
            )

    # 3. Invalid model names (non-system.ai, empty suffix, leading dash/dot/underscore, >128 suffix, traversal, Unicode, cap_assistant)
    for cap_model in ("system.ai.cap_assistant", "system.ai.cap_assistant[1m]"):
        with pytest.raises(ValueError, match="cap_assistant"):
            draft_change._parse_offer_system_ai_model_payload(
                json.dumps({
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "model": cap_model,
                    "acknowledged_risks": True,
                })
            )

    ok_128 = "system.ai." + ("a" * 128)
    parsed_128 = draft_change._parse_offer_system_ai_model_payload(
        json.dumps({
            "agent": "CODING_AGENT_CLAUDE_CODE",
            "model": ok_128,
            "acknowledged_risks": True,
        })
    )
    assert parsed_128["model"] == ok_128

    bad_models = [
        "test_cat.cap_gateway.coding_default",
        "databricks-claude-sonnet-4-5",
        "system.ai.",
        "system.ai.-claude",
        "system.ai._claude",
        "system.ai..claude",
        "system.ai.claude..sonnet",
        "system.ai.claude/sonnet",
        "system.ai.claude\\sonnet",
        "system.ai.cap_assistant",
        "system.ai.claude\n",
        "system.ai.claude\u200b",
        "system.ai.claude\u202e",
        "system.ai.claude\ufff9",
        "system.ai.claude\ue000",
        "system.ai.claude\U000e0001",
        "system.ai." + ("a" * 129),
    ]
    for bad_model in bad_models:
        with pytest.raises(ValueError):
            draft_change.draft_change(
                action="offer_system_ai_model",
                env=ENV,
                change_id="bad-model",
                base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"],
                edits_json=json.dumps({
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "model": bad_model,
                    "acknowledged_risks": True,
                }),
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"],
            )

    # 4. Disabled agent & unknown agent & missing installed_digest
    with pytest.raises(ValueError, match="not enabled"):
        draft_change.draft_change(
            action="offer_system_ai_model",
            env=ENV,
            change_id="disabled-codex",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "agent": "CODING_AGENT_CODEX",
                "model": "system.ai.databricks-gpt-5-2",
                "acknowledged_risks": True,
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    with pytest.raises(ValueError, match="invalid agent"):
        draft_change.draft_change(
            action="offer_system_ai_model",
            env=ENV,
            change_id="unknown-agent",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "agent": "CODING_AGENT_GEMINI",
                "model": "system.ai.databricks-gpt-5-2",
                "acknowledged_risks": True,
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    with pytest.raises(ValueError, match="installed_digest is required"):
        draft_change.draft_change(
            action="offer_system_ai_model",
            env=ENV,
            change_id="no-digest",
            base_release=env_dirs["base_release"],
            installed_digest="",
            edits_json=json.dumps({
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model": "system.ai.databricks-claude-sonnet-4-5",
                "acknowledged_risks": True,
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # 5. set_harness_models and edit_coding_agent_config STILL refuse system.ai.*
    with pytest.raises(ValueError, match=r"Offer a system\.ai model directly"):
        draft_change.draft_change(
            action="set_harness_models",
            env=ENV,
            change_id="still-refused-shm",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": [
                    "test_cat.cap_gateway.coding_default",
                    "system.ai.databricks-claude-sonnet-4-5",
                ],
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    with pytest.raises(ValueError, match=r"Offer a system\.ai model directly"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env=ENV,
            change_id="still-refused-cac",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "ops": [{
                    "op": "set_harness_models",
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "model_services": [
                        "test_cat.cap_gateway.coding_default",
                        "system.ai.databricks-claude-sonnet-4-5",
                    ],
                }],
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )


def test_offer_system_ai_model_pt7_post_offer_lifecycle_and_change_md_parity(tmp_path: Path) -> None:
    """PT7: only ONE model_services entry added on target agent; post-offer edits work; warnings match change.md."""
    import copy

    # 1. Read .agents/skills/kit-admin/change.md directly and verify all 4 OFFER_SYSTEM_AI_WARNINGS match
    change_md = (REPO_ROOT / ".agents" / "skills" / "kit-admin" / "change.md").read_text(encoding="utf-8")
    norm_md = " ".join(change_md.replace("`", "").lower().split())
    assert len(draft_change.OFFER_SYSTEM_AI_WARNINGS) == 4
    for w in draft_change.OFFER_SYSTEM_AI_WARNINGS:
        clause = w.rstrip(".").lower()
        assert clause in norm_md, f"warning clause missing from change.md: {w!r}"

    # 2. PT7: deep-compare new_cfg against old_cfg (only target agent's models.model_services gains strictly ONE entry)
    old_cfg = {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {
                        "model_services": [
                            "test_cat.cap_gateway.coding_default",
                            "test_cat.cap_gateway.coding_fast",
                            "test_cat.cap_gateway.coding_opus",
                        ]
                    },
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
                },
            },
            {
                "agent": "CODING_AGENT_CODEX",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_codex"]},
                    "default_models": {},
                },
            },
        ],
        "mcp_servers": {"names": ["system.ai.genie_one_mcp"]},
    }
    env_dirs = _setup_cac_env(tmp_path / "pt7", coding_agent_config=json.dumps(old_cfg, indent=2) + "\n")
    res_offer = draft_change.draft_change(
        action="offer_system_ai_model",
        env=ENV,
        change_id="pt7-offer-claude",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "agent": "CODING_AGENT_CLAUDE_CODE",
            "model": "system.ai.databricks-claude-sonnet-4-5",
            "acknowledged_risks": True,
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res_offer["ok"] is True
    new_cfg = json.loads(
        (
            env_dirs["changes_volume"] / "pt7-offer-claude" / "files" / "config" / ENV / "coding-agent-config.json"
        ).read_text(encoding="utf-8")
    )
    expected_cfg = copy.deepcopy(old_cfg)
    expected_claude = next(
        e for e in expected_cfg["enabled_agents"] if e["agent"] == "CODING_AGENT_CLAUDE_CODE"
    )
    expected_claude["config"]["models"]["model_services"].append("system.ai.databricks-claude-sonnet-4-5")
    assert new_cfg == expected_cfg

    # 3. Post-offer lifecycle: land new_cfg as installed config, then verify all 5 follow-up edits work
    #    while adding a SECOND new system.ai.* entry is still refused.
    env_post = _setup_cac_env(tmp_path / "post-offer", coding_agent_config=json.dumps(new_cfg, indent=2) + "\n")
    # (a) MCP kill
    assert draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="post-mcp-kill",
        base_release=env_post["base_release"],
        installed_digest=env_post["installed_digest"],
        edits_json=json.dumps({"ops": [{"op": "remove_mcp_server", "name": "system.ai.genie_one_mcp"}]}),
        releases_volume=env_post["releases_volume"],
        inputs_volume=env_post["inputs_volume"],
        changes_volume=env_post["changes_volume"],
    )["ok"] is True
    # (b) MCP add
    assert draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="post-mcp-add",
        base_release=env_post["base_release"],
        installed_digest=env_post["installed_digest"],
        edits_json=json.dumps({"ops": [{"op": "add_mcp_server", "name": "test_cat.cap_mcp.docs"}]}),
        releases_volume=env_post["releases_volume"],
        inputs_volume=env_post["inputs_volume"],
        changes_volume=env_post["changes_volume"],
    )["ok"] is True
    # (c) Harness setting
    assert draft_change.draft_change(
        action="edit_coding_agent_config",
        env=ENV,
        change_id="post-setting",
        base_release=env_post["base_release"],
        installed_digest=env_post["installed_digest"],
        edits_json=json.dumps({
            "ops": [{"op": "set_harness_setting", "agent": "CODING_AGENT_CLAUDE_CODE", "key": "tracing", "value": {"enabled": True}}]
        }),
        releases_volume=env_post["releases_volume"],
        inputs_volume=env_post["inputs_volume"],
        changes_volume=env_post["changes_volume"],
    )["ok"] is True
    # (d) Another agent's set_harness_models (Codex)
    assert draft_change.draft_change(
        action="set_harness_models",
        env=ENV,
        change_id="post-codex-models",
        base_release=env_post["base_release"],
        installed_digest=env_post["installed_digest"],
        edits_json=json.dumps({
            "agent": "CODING_AGENT_CODEX",
            "model_services": ["test_cat.cap_gateway.coding_codex"],
            "default_models": {"default_model": "test_cat.cap_gateway.coding_codex"},
        }),
        releases_volume=env_post["releases_volume"],
        inputs_volume=env_post["inputs_volume"],
        changes_volume=env_post["changes_volume"],
    )["ok"] is True
    # (e) Promoting ALREADY-OFFERED Claude model to default via set_harness_models
    assert draft_change.draft_change(
        action="set_harness_models",
        env=ENV,
        change_id="post-promote-default",
        base_release=env_post["base_release"],
        installed_digest=env_post["installed_digest"],
        edits_json=json.dumps({
            "agent": "CODING_AGENT_CLAUDE_CODE",
            "model_services": [
                "test_cat.cap_gateway.coding_default",
                "test_cat.cap_gateway.coding_fast",
                "test_cat.cap_gateway.coding_opus",
                "system.ai.databricks-claude-sonnet-4-5",
            ],
            "default_models": {"default_model": "system.ai.databricks-claude-sonnet-4-5"},
        }),
        releases_volume=env_post["releases_volume"],
        inputs_volume=env_post["inputs_volume"],
        changes_volume=env_post["changes_volume"],
    )["ok"] is True
    # Adding a SECOND new system.ai.* entry via set_harness_models is still refused!
    with pytest.raises(ValueError, match=r"Offer a system\.ai model directly"):
        draft_change.draft_change(
            action="set_harness_models",
            env=ENV,
            change_id="post-second-sysai-refused",
            base_release=env_post["base_release"],
            installed_digest=env_post["installed_digest"],
            edits_json=json.dumps({
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": [
                    "test_cat.cap_gateway.coding_default",
                    "system.ai.databricks-claude-sonnet-4-5",
                    "system.ai.databricks-claude-opus-4-6",
                ],
            }),
            releases_volume=env_post["releases_volume"],
            inputs_volume=env_post["inputs_volume"],
            changes_volume=env_post["changes_volume"],
        )


def test_offer_system_ai_model_foldin_second_offer_allowed_and_already_listed_refused(
    tmp_path: Path,
) -> None:
    """Wave V Step 4 fold-ins: second offer for a different model adds exactly one more entry;
    already-listed model refuses with 'already listed; nothing to draft' (TS parity)."""
    import copy

    first_sysai = "system.ai.databricks-claude-sonnet-4-5"
    second_sysai = "system.ai.databricks-claude-opus-4-6"
    cfg_with_first = {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {
                        "model_services": [
                            "test_cat.cap_gateway.coding_default",
                            first_sysai,
                        ]
                    },
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
                },
            },
            {
                "agent": "CODING_AGENT_CODEX",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_codex"]},
                    "default_models": {},
                },
            },
        ],
    }
    env_dirs = _setup_cac_env(tmp_path / "offer_foldin", coding_agent_config=json.dumps(cfg_with_first, indent=2) + "\n")

    # 1. Already-listed model -> refused with exact TS parity wording
    with pytest.raises(ValueError, match="already listed; nothing to draft"):
        draft_change.draft_change(
            action="offer_system_ai_model",
            env=ENV,
            change_id="offer-already-listed-refused",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model": first_sysai,
                "acknowledged_risks": True,
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # 2. Second offer for a DIFFERENT model -> allowed and adds strictly ONE more entry
    res = draft_change.draft_change(
        action="offer_system_ai_model",
        env=ENV,
        change_id="offer-second-model-allowed",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "agent": "CODING_AGENT_CLAUDE_CODE",
            "model": second_sysai,
            "acknowledged_risks": True,
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res["ok"] is True
    written_cfg = json.loads(
        (
            env_dirs["changes_volume"]
            / "offer-second-model-allowed"
            / "files"
            / "config"
            / ENV
            / "coding-agent-config.json"
        ).read_text(encoding="utf-8")
    )
    expected_cfg = copy.deepcopy(cfg_with_first)
    expected_cfg["enabled_agents"][0]["config"]["models"]["model_services"].append(second_sysai)
    assert written_cfg == expected_cfg
    assert len(written_cfg["enabled_agents"][0]["config"]["models"]["model_services"]) == 3


def test_edit_prices_and_eval_suite_kind_required_gate_weakening_and_bounds() -> None:
    """Verify required price kind (P5), source (P6), op cap (P9), margin bounds (P12/P13/T1/T7), and gate-weakening warnings."""
    with pytest.raises(ValueError, match=r"kind"):
        draft_change._parse_edit_prices_payload(
            json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "source": "s"}])
        )
    with pytest.raises(ValueError, match=r"source"):
        draft_change._parse_edit_prices_payload(
            json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": "fitted", "source": " "}])
        )
    with pytest.raises(ValueError, match=r"exceeds 50 operations"):
        draft_change._parse_edit_prices_payload(
            json.dumps([{"op": "remove_price", "model": f"m{i}"} for i in range(51)])
        )
    with pytest.raises(ValueError, match=r"profile\.margin must be a positive number \(> 0\)"):
        draft_change._parse_edit_eval_suite_payload(json.dumps({"suite_name": "s1", "profile": {"margin": 0}}))
    with pytest.raises(ValueError, match=r"between 0\.001 \(inclusive\) and 1 \(exclusive\)"):
        draft_change._parse_edit_eval_suite_payload(json.dumps({"suite_name": "s1", "profile": {"margin": 0.0005}}))
    with pytest.raises(ValueError, match=r"between 0\.001 \(inclusive\) and 1 \(exclusive\)"):
        draft_change._parse_edit_eval_suite_payload(json.dumps({"suite_name": "s1", "profile": {"margin": 1.0}}))

    assert draft_change.detect_gate_weakening_warnings({"margin": 0.05}, {"margin": 0.1}) == [
        "This weakens the gate: margin 0.05 → 0.1"
    ]
    assert draft_change.detect_gate_weakening_warnings({"margin": 0.05}, {}) == [
        "This weakens the gate: margin 0.05 → none"
    ]
    assert draft_change.detect_gate_weakening_warnings({"margin": 0.1}, {"margin": 0.1, "kind": "regression"}) == [
        "This weakens the gate: kind capability → regression — Safe and Better can't be shown; regression suites only catch Worse and Broken"
    ]
    assert draft_change.detect_gate_weakening_warnings({"margin": 0.1}, {"margin": 0.05}) == []

    # E1: edit_eval_suite defaults anchors: [] and validates margin_rationale.
    parsed_profile = draft_change._parse_edit_eval_suite_payload(
        json.dumps({"suite_name": "s1", "profile": {"margin": 0.08, "margin_rationale": "Pre-registered 8pp limit"}})
    )
    assert parsed_profile["profile"]["anchors"] == []
    assert parsed_profile["profile"]["margin"] == 0.08
    assert parsed_profile["profile"]["margin_rationale"] == "Pre-registered 8pp limit"

    parsed_anchored = draft_change._parse_edit_eval_suite_payload(
        json.dumps({"suite_name": "s1", "profile": {"anchors": ["t1"], "margin": 0.1}})
    )
    assert parsed_anchored["profile"]["anchors"] == ["t1"]

    with pytest.raises(ValueError, match=r"margin_rationale"):
        draft_change._parse_edit_eval_suite_payload(
            json.dumps({"suite_name": "s1", "profile": {"margin": 0.1, "margin_rationale": "   "}})
        )
    with pytest.raises(ValueError, match=r"margin_rationale"):
        draft_change._parse_edit_eval_suite_payload(
            json.dumps({"suite_name": "s1", "profile": {"margin": 0.1, "margin_rationale": "x" * 301}})
        )



# ==============================================================================
# Family C: Skills Overlay (`draft_skill_version` + `skills.names`)
# ==============================================================================

SCHEMAS_YML_SRC = REPO_ROOT / "bundles" / "core" / "resources" / "schemas.yml"
MAIN_TF_SRC = REPO_ROOT / "infra" / "terraform" / "workspace" / "main.tf"
SAMPLE_USER_HASH = "0123456789abcdef"
SAMPLE_STAGING_ID = "stg-0123456789abcdef01234567"


def _make_skill_md_bytes(skill_name: str, description: str, body: str) -> bytes:
    return f"---\nname: {skill_name}\ndescription: {json.dumps(description, ensure_ascii=False)}\n---\n\n{body.strip(chr(10))}\n".encode(
        "utf-8"
    )


def _stage_skill_files(
    sessions_vol: Path,
    files: dict[str, bytes],
    *,
    user_hash: str = SAMPLE_USER_HASH,
    staging_id: str = SAMPLE_STAGING_ID,
) -> tuple[Path, dict[str, str]]:
    staged_dir = sessions_vol / "_skills_staging" / user_hash / staging_id
    staged_dir.mkdir(parents=True, exist_ok=True)
    manifest: dict[str, str] = {}
    for rel, raw in sorted(files.items()):
        p = staged_dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(raw)
        manifest[rel] = _sha256(raw)
    return staged_dir, manifest


def _setup_skills_env(
    tmp_path: Path,
    *,
    env: str = ENV,
    kit_yaml: str | None = None,
    coding_agent_config: str | None = None,
    extra_release_entries: dict[str, bytes] | None = None,
    extra_installed_files: dict[str, bytes] | None = None,
) -> dict[str, Any]:
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "sessions"
    for d in (releases_vol, inputs_vol, changes_vol, sessions_vol):
        d.mkdir(parents=True, exist_ok=True)

    rel_entries = {
        "skills/release-notes/v1/release-notes/SKILL.md": (
            REPO_ROOT / "skills" / "release-notes" / "v1" / "release-notes" / "SKILL.md"
        ).read_bytes(),
        "skills/release-notes/v2/release-notes/SKILL.md": (
            REPO_ROOT / "skills" / "release-notes" / "v2" / "release-notes" / "SKILL.md"
        ).read_bytes(),
    }
    if extra_release_entries:
        rel_entries.update(extra_release_entries)
    base_release = _make_full_release_zip(releases_vol, extra_entries=rel_entries)

    files: dict[str, bytes] = {
        f"config/{env}/kit.yaml": (kit_yaml if kit_yaml is not None else _default_realistic_kit_yaml()).encode("utf-8"),
        f"config/{env}/coding-agent-config.json": (
            coding_agent_config if coding_agent_config is not None else _default_realistic_coding_agent_config()
        ).encode("utf-8"),
        f"config/{env}/kill-switch.json": _default_realistic_kill_switch().encode("utf-8"),
        f"config/{env}/client.json": b'{"claude_code": "2.1.312", "codex": "0.166.0"}\n',
    }
    if extra_installed_files:
        files.update(extra_installed_files)

    manifest_bytes = "".join(f"100644 {_sha256(files[p])} {p}\n" for p in sorted(files)).encode("utf-8")
    digest = _sha256(manifest_bytes)
    installed_dir = inputs_vol / env / digest
    for rel, data in files.items():
        p = installed_dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    (installed_dir / "INPUTS").write_bytes(manifest_bytes)
    return {
        "releases_volume": releases_vol,
        "inputs_volume": inputs_vol,
        "changes_volume": changes_vol,
        "sessions_volume": sessions_vol,
        "base_release": base_release,
        "installed_digest": digest,
        "installed_dir": installed_dir,
    }


def test_skill_schemas_match_bundles_core_and_terraform_drift_check() -> None:
    """SKILL_SCHEMAS stays in exact step with bundles/core/resources/schemas.yml and infra/terraform/workspace/main.tf."""
    schemas_doc = yaml.safe_load(SCHEMAS_YML_SRC.read_text(encoding="utf-8"))
    bundle_skill_schemas = frozenset(
        val["name"]
        for val in schemas_doc["resources"]["schemas"].values()
        if isinstance(val, dict) and str(val.get("name", "")).startswith("cap_skills_")
    )
    assert bundle_skill_schemas == frozenset({"cap_skills_stable", "cap_skills_beta"})
    assert draft_change.SKILL_SCHEMAS == bundle_skill_schemas

    main_tf_text = MAIN_TF_SRC.read_text(encoding="utf-8")
    m = re.search(r"skill_readers\s*=\s*merge\((.*?)\n\s*\)", main_tf_text, flags=re.DOTALL)
    assert m is not None, "could not find skill_readers merge block in main.tf"
    tf_skill_schemas = frozenset(re.findall(r'schema\s*=\s*"(cap_skills_[a-z0-9_]+)"', m.group(1)))
    assert tf_skill_schemas == draft_change.SKILL_SCHEMAS
    assert draft_change.MAX_SKILL_EDITS_BYTES == draft_change.MAX_EDITS_BYTES == 8192
    assert draft_change.MAX_SKILL_FILE_BYTES == 262144
    assert draft_change.MAX_SKILL_TOTAL_BYTES == 2097152
    assert draft_change.SKILL_MODES == ("stage_version", "set_enabled_skills")


def test_draft_skill_version_staged_happy_paths_and_register_in_config(tmp_path: Path) -> None:
    """Drafts verbatim staged SKILL.md + companion files (mode 100644), allows v3 of release skill, and updates skills.names."""
    ops_changes = _load_ops_changes_module()
    env_dirs = _setup_skills_env(
        tmp_path,
        coding_agent_config=_default_realistic_coding_agent_config(indent=4, trailing_nl=True),
    )

    # 1. Staged skill with companion file, without registering in config
    sql_md = _make_skill_md_bytes(
        "sql-style",
        'Team SQL rules: quote &anchor, *alias, #comment, and "identifiers" cleanly.',
        "# SQL Style\n\n\t- Always use `IDENTIFIER(:catalog || ...)`.",
    )
    ref_md = b"# Examples\n\n- `SELECT * FROM IDENTIFIER(:catalog || '.cap_obs.gateway_requests')`\n"
    _, manifest1 = _stage_skill_files(
        env_dirs["sessions_volume"],
        {"SKILL.md": sql_md, "references/examples.md": ref_md},
        staging_id="stg-111111111111111111111111",
    )

    payload1 = {
        "mode": "stage_version",
        "staging_user_hash": SAMPLE_USER_HASH,
        "staging_id": "stg-111111111111111111111111",
        "skill_name": "sql-style",
        "version": 1,
        "files_manifest": manifest1,
        "register_in_config": False,
    }
    res1 = draft_change.draft_change(
        action="draft_skill_version",
        env=ENV,
        change_id="skill-sql-v1",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps(payload1),
        by="alice@example.com\r\n",
        note="Add SQL style v1",
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        sessions_volume=env_dirs["sessions_volume"],
    )
    assert res1["ok"] is True
    assert res1["action"] == "draft_skill_version"
    assert res1["files"] == [
        "add skills/sql-style/v1/sql-style/SKILL.md",
        "add skills/sql-style/v1/sql-style/references/examples.md",
    ]

    skill_out = env_dirs["changes_volume"] / "skill-sql-v1" / "files" / "skills" / "sql-style" / "v1" / "sql-style" / "SKILL.md"
    assert skill_out.read_bytes() == sql_md
    ref_out = (
        env_dirs["changes_volume"]
        / "skill-sql-v1"
        / "files"
        / "skills"
        / "sql-style"
        / "v1"
        / "sql-style"
        / "references"
        / "examples.md"
    )
    assert ref_out.read_bytes() == ref_md

    meta1 = json.loads((env_dirs["changes_volume"] / "skill-sql-v1" / "change.json").read_text(encoding="utf-8"))
    assert meta1["note"] == "by alice@example.com: Add SQL style v1"
    assert all(f["mode"] == "100644" and f["op"] == "add" for f in meta1["files"])

    listing = (env_dirs["installed_dir"] / "INPUTS").read_bytes()
    applied_tree = ops_changes.read_tree(env_dirs["installed_dir"], ENV, listing)
    change_obj = ops_changes.load_change(env_dirs["changes_volume"] / "skill-sql-v1", ENV)
    with zipfile.ZipFile(env_dirs["releases_volume"] / env_dirs["base_release"] / "cap-kit-test.zip", "r") as zf:
        rel_paths = {line.split(" ", 2)[2] for line in zf.read("MANIFEST").decode("utf-8").splitlines() if line}
    new_tree = ops_changes.apply_change(applied_tree, env_dirs["base_release"], change_obj, env_dirs["base_release"], rel_paths, env=ENV)
    report_lines = ops_changes.report(applied_tree, new_tree, ENV)
    assert any("add skills/sql-style/v1/sql-style/SKILL.md [skill changed:" in line for line in report_lines)

    # 2. v3 of release-notes (unquoted description in frontmatter, like real repo SKILL.md!) + register_in_config=True
    rn_v3_bytes = (
        b"---\n"
        b"name: release-notes\n"
        b"description: Write changelog entries in v3 format whenever changing Python modules.\n"
        b"---\n\n"
        b"# Release notes v3\n\nAdd one bullet under Unreleased.\n"
    )
    _, manifest2 = _stage_skill_files(
        env_dirs["sessions_volume"],
        {"SKILL.md": rn_v3_bytes},
        staging_id="stg-222222222222222222222222",
    )
    res2 = draft_change.draft_change(
        action="draft_skill_version",
        env=ENV,
        change_id="skill-rn-v3",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "staging_user_hash": SAMPLE_USER_HASH,
            "staging_id": "stg-222222222222222222222222",
            "skill_name": "release-notes",
            "version": 3,
            "files_manifest": manifest2,
            "register_in_config": True,
            "skills_schema": "cap_skills_beta",
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        sessions_volume=env_dirs["sessions_volume"],
    )
    assert res2["ok"] is True
    assert res2["files"] == [
        f"modify config/{ENV}/coding-agent-config.json",
        "add skills/release-notes/v3/release-notes/SKILL.md",
    ]
    cfg_text = (
        env_dirs["changes_volume"] / "skill-rn-v3" / "files" / "config" / ENV / "coding-agent-config.json"
    ).read_text(encoding="utf-8")
    assert '    "default_agent"' in cfg_text
    cfg_doc = json.loads(cfg_text)
    assert cfg_doc["skills"] == {"names": ["test_cat.cap_skills_beta.release-notes-v3"]}
    assert cfg_doc["mcp_servers"] == {"names": ["system.ai.genie_one_mcp"]}

    # 3. Idempotent/deduped when FQN is already in coding-agent-config.json skills.names
    cfg_already = json.loads(_default_realistic_coding_agent_config())
    cfg_already["skills"] = {"names": ["test_cat.cap_skills_stable.team-guide-v1"]}
    env_dedup = _setup_skills_env(tmp_path / "dedup", coding_agent_config=json.dumps(cfg_already, indent=2) + "\n")
    _, manifest_dedup = _stage_skill_files(
        env_dedup["sessions_volume"],
        {"SKILL.md": _make_skill_md_bytes("team-guide", "Team guide.", "# Guide")},
        staging_id="stg-333333333333333333333333",
    )
    res_dedup = draft_change.draft_change(
        action="draft_skill_version",
        env=ENV,
        change_id="skill-dedup",
        base_release=env_dedup["base_release"],
        installed_digest=env_dedup["installed_digest"],
        edits_json=json.dumps({
            "staging_user_hash": SAMPLE_USER_HASH,
            "staging_id": "stg-333333333333333333333333",
            "skill_name": "team-guide",
            "version": 1,
            "files_manifest": manifest_dedup,
            "register_in_config": True,
            "skills_schema": "cap_skills_stable",
        }),
        releases_volume=env_dedup["releases_volume"],
        inputs_volume=env_dedup["inputs_volume"],
        changes_volume=env_dedup["changes_volume"],
        sessions_volume=env_dedup["sessions_volume"],
    )
    assert res_dedup["files"] == ["add skills/team-guide/v1/team-guide/SKILL.md"]


def test_draft_skill_version_refuses_shadowing_release_version_and_mutating_applied_version(tmp_path: Path) -> None:
    """Refuses shadowing any release skill version folder AND mutating an existing applied skill version."""
    applied_skill_md = _make_skill_md_bytes("team-notes", "Team notes v1", "# Team notes")
    env_dirs = _setup_skills_env(
        tmp_path,
        extra_release_entries={"skills/extra-rel/v4/extra-rel/helper.txt": b"owned by release\n"},
        extra_installed_files={
            "skills/team-notes/v1/team-notes/SKILL.md": applied_skill_md,
            "skills/partial-applied/v2/partial-applied/notes.txt": b"existing v2 file\n",
        },
    )

    counter = 0

    def _run(skill_name: str, version: int, cid: str) -> dict[str, Any]:
        nonlocal counter
        counter += 1
        sid = f"stg-{counter:024x}"
        _, manifest = _stage_skill_files(
            env_dirs["sessions_volume"],
            {"SKILL.md": _make_skill_md_bytes(skill_name, "Desc", "# Body")},
            staging_id=sid,
        )
        return draft_change.draft_change(
            action="draft_skill_version",
            env=ENV,
            change_id=cid,
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "staging_user_hash": SAMPLE_USER_HASH,
                "staging_id": sid,
                "skill_name": skill_name,
                "version": version,
                "files_manifest": manifest,
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            sessions_volume=env_dirs["sessions_volume"],
        )

    # 1. Shadowing release-notes v1 or v2 (shipped in release MANIFEST) -> refused
    with pytest.raises(ValueError, match=r"release MANIFEST already ships skills/release-notes/v1/"):
        _run("release-notes", 1, "ref-rel-v1")
    with pytest.raises(ValueError, match=r"release MANIFEST already ships skills/release-notes/v2/"):
        _run("release-notes", 2, "ref-rel-v2")
    with pytest.raises(ValueError, match=r"release MANIFEST already ships skills/extra-rel/v4/"):
        _run("extra-rel", 4, "ref-rel-v4-folder")

    # 2. Mutating existing applied version -> refused with v+1 guidance
    with pytest.raises(ValueError, match=r"cannot mutate existing applied skill version skills/team-notes/v1/.*bump to v2"):
        _run("team-notes", 1, "ref-applied-v1")
    with pytest.raises(ValueError, match=r"cannot mutate existing applied skill version skills/partial-applied/v2/.*bump to v3"):
        _run("partial-applied", 2, "ref-applied-v2-folder")

    assert list(env_dirs["changes_volume"].iterdir()) == []

    # 3. Bumping applied skill to v2 succeeds cleanly
    ok = _run("team-notes", 2, "ok-team-notes-v2")
    assert ok["ok"] is True
    assert ok["files"] == ["add skills/team-notes/v2/team-notes/SKILL.md"]


def test_draft_skill_version_strict_validation_binary_tamper_frontmatter_and_bounds(tmp_path: Path) -> None:
    """Covers binary/NUL/non-UTF-8 refusal, SHA-256 tamper/extra-file/symlink refusal, frontmatter, and byte caps."""
    env_dirs = _setup_skills_env(tmp_path)
    seq = 0

    def _run_staged(
        staged_files: dict[str, bytes],
        *,
        skill_name: str = "valid-skill",
        version: int = 1,
        manifest_override: dict[str, str] | None = None,
        extra_payload: dict[str, Any] | None = None,
        cid: str = "ref-skill",
    ) -> dict[str, Any]:
        nonlocal seq
        seq += 1
        sid = f"stg-{seq:024x}"
        _, manifest = _stage_skill_files(env_dirs["sessions_volume"], staged_files, staging_id=sid)
        payload: dict[str, Any] = {
            "staging_user_hash": SAMPLE_USER_HASH,
            "staging_id": sid,
            "skill_name": skill_name,
            "version": version,
            "files_manifest": manifest_override if manifest_override is not None else manifest,
            **(extra_payload or {}),
        }
        return draft_change.draft_change(
            action="draft_skill_version",
            env=ENV,
            change_id=cid,
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps(payload),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            sessions_volume=env_dirs["sessions_volume"],
        )

    valid_md = _make_skill_md_bytes("valid-skill", "Valid description.", "# Valid body")

    # 1. Binary NUL bytes & invalid non-UTF-8 bytes refused in SKILL.md and companion files
    with pytest.raises(ValueError, match=r"binary NUL"):
        _run_staged({"SKILL.md": valid_md + b"\x00binary"})
    with pytest.raises(ValueError, match=r"binary or non-UTF-8"):
        _run_staged({"SKILL.md": b"---\nname: valid-skill\ndescription: \"ok\"\n---\n\n\xff\xfe\xfd\n"})
    with pytest.raises(ValueError, match=r"binary NUL"):
        _run_staged({"SKILL.md": valid_md, "references/bin.dat": b"PNG\x89\x00\x01"})
    with pytest.raises(ValueError, match=r"binary or non-UTF-8"):
        _run_staged({"SKILL.md": valid_md, "references/bad.md": b"# Bad\n\xff\xfe\n"})
    with pytest.raises(ValueError, match=r"U\+FEFF on line 1"):
        _run_staged({"SKILL.md": b"\xef\xbb\xbf" + valid_md})
    with pytest.raises(ValueError, match=r"U\+000D on line 1"):
        _run_staged({"SKILL.md": valid_md.replace(b"\n", b"\r\n")})

    # 2. SHA-256 mismatch, extra unlisted file in staged dir, missing file, and symlink in staged dir -> refused
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        _run_staged({"SKILL.md": valid_md}, manifest_override={"SKILL.md": "f" * 64})
    with pytest.raises(ValueError, match="unexpected file"):
        _run_staged(
            {"SKILL.md": valid_md, "sneaky.md": b"# Sneaky\n"},
            manifest_override={"SKILL.md": _sha256(valid_md)},
        )
    with pytest.raises(ValueError, match="missing expected file"):
        _run_staged(
            {"SKILL.md": valid_md},
            manifest_override={"SKILL.md": _sha256(valid_md), "missing.md": "e" * 64},
        )
    symlink_sid = "stg-999999999999999999999999"
    sdir, sman = _stage_skill_files(env_dirs["sessions_volume"], {"SKILL.md": valid_md}, staging_id=symlink_sid)
    (sdir / "link.md").symlink_to(sdir / "SKILL.md")
    with pytest.raises(ValueError, match="symlink"):
        draft_change.draft_change(
            action="draft_skill_version",
            env=ENV,
            change_id="ref-symlink-staged",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "staging_user_hash": SAMPLE_USER_HASH,
                "staging_id": symlink_sid,
                "skill_name": "valid-skill",
                "version": 1,
                "files_manifest": sman,
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            sessions_volume=env_dirs["sessions_volume"],
        )

    # 3. SKILL.md frontmatter validation (missing delimiter, name mismatch, missing description, YAML anchor, extra key, >512 desc)
    for bad_md, match_re in (
        (b"# No frontmatter\n", "frontmatter"),
        (b"---\nname: valid-skill\ndescription: \"ok\"\n", "closing"),
        (b"---\nname: valid-skill\ndescription: \"ok\"\n---\n   \n", "body after frontmatter"),
        (b"---\nname: other-name\ndescription: \"ok\"\n---\n\n# Body\n", "does not match skill_name"),
        (b"---\nname: valid-skill\n---\n\n# Body\n", "missing required field"),
        (b"---\nname: valid-skill\ndescription: \"ok\"\nauthor: \"x\"\n---\n\n# Body\n", "unknown field"),
        (b"---\nname: &a valid-skill\ndescription: *a\n---\n\n# Body\n", "not plain YAML"),
        (b"---\nname: yes\ndescription: \"ok\"\n---\n\n# Body\n", "not plain YAML"),
        (_make_skill_md_bytes("valid-skill", "d" * 513, "# Body"), "512"),
    ):
        with pytest.raises(ValueError, match=match_re):
            _run_staged({"SKILL.md": bad_md}, skill_name="yes" if b"name: yes" in bad_md else "valid-skill")

    # 4. Exact 256 KiB (262144) per-file cap and 2 MiB (2097152) total cap
    prefix_bytes = b'---\nname: s\ndescription: "d"\n---\n\n'
    exact_file_cap = prefix_bytes + b"b" * (262144 - len(prefix_bytes) - 1) + b"\n"
    assert len(exact_file_cap) == 262144
    assert draft_change.validate_skill_markdown_bytes(exact_file_cap, expected_skill_name="s")["name"] == "s"

    with pytest.raises(ValueError, match="262144"):
        _run_staged({"SKILL.md": exact_file_cap + b"!"}, skill_name="s")

    # 9 files of ~240 KiB each exceed 2 MiB (2097152) total cap while each file is < 256 KiB
    chunk_240k = b"x" * (240 * 1024 - 1) + b"\n"
    over_total_files: dict[str, bytes] = {"SKILL.md": _make_skill_md_bytes("s", "multi", "# Multi")}
    for idx in range(9):
        over_total_files[f"refs/part{idx}.md"] = chunk_240k
    with pytest.raises(ValueError, match="2097152"):
        _run_staged(over_total_files, skill_name="s")

    # 5. Payload field validation (bad skill_name, version, staging_id, staging_user_hash, schema, inline body rejected!)
    valid_manifest = {"SKILL.md": "a" * 64}
    base_payload = {
        "staging_user_hash": SAMPLE_USER_HASH,
        "staging_id": SAMPLE_STAGING_ID,
        "skill_name": "valid-skill",
        "version": 1,
        "files_manifest": valid_manifest,
    }
    for bad_patch in (
        {"mode": "add_version"},
        {"body": "# LLM injected text"},
        {"staging_user_hash": "../escape"},
        {"staging_user_hash": "0123456789ABCDEF"},
        {"staging_id": "stg-bad"},
        {"skill_name": "../escape"},
        {"skill_name": "snake_case"},
        {"skill_name": "Upper"},
        {"skill_name": "a" * 64},
        {"version": 0},
        {"version": 1000},
        {"version": True},
        {"version": "1"},
        {"register_in_config": 1},
        {"skills_schema": "cap_skills_candidate"},
        {"files_manifest": {}},
        {"files_manifest": {"other.md": "a" * 64}},
        {"files_manifest": {"SKILL.md": "a" * 64, "../escape.md": "b" * 64}},
        {"files_manifest": {"SKILL.md": "a" * 64, "skill.md": "b" * 64}},
    ):
        with pytest.raises(ValueError):
            draft_change._parse_draft_skill_version_payload(json.dumps({**base_payload, **bad_patch}))

    # Missing staging_volume and sessions_volume refused when mode == "stage_version"
    with pytest.raises(ValueError, match=r"staging_volume \(or sessions_volume\) is required"):
        draft_change.draft_change(
            action="draft_skill_version",
            env=ENV,
            change_id="ref-no-sessions-vol",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps(base_payload),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            sessions_volume=None,
        )

    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_draft_skill_version_set_enabled_skills_and_guards(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Tests set_enabled_skills happy paths, FQN validation, missing SKILL.md check, empty digest, and kit.yaml tripwire."""
    applied_md = b"---\nname: team-notes\ndescription: \"Team notes\"\n---\n\n# Notes\n"
    env_dirs = _setup_skills_env(
        tmp_path,
        extra_installed_files={"skills/team-notes/v2/team-notes/SKILL.md": applied_md},
    )

    # 1. Enable both a release skill (release-notes-v1) and an applied skill (team-notes-v2)
    enable_payload = {
        "mode": "set_enabled_skills",
        "names": [
            "test_cat.cap_skills_stable.release-notes-v1",
            "test_cat.cap_skills_beta.team-notes-v2",
        ],
    }
    res = draft_change.draft_change(
        action="draft_skill_version",
        env=ENV,
        change_id="skills-enable-2",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps(enable_payload),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res["ok"] is True
    assert res["files"] == [f"modify config/{ENV}/coding-agent-config.json"]
    cfg_doc = json.loads(
        (env_dirs["changes_volume"] / "skills-enable-2" / "files" / "config" / ENV / "coding-agent-config.json").read_text("utf-8")
    )
    assert cfg_doc["skills"] == {"names": enable_payload["names"]}

    # 2. Clear enabled skills back to [] when skills.names is currently non-empty
    cfg_with_skills = json.loads(_default_realistic_coding_agent_config())
    cfg_with_skills["skills"] = {"names": ["test_cat.cap_skills_stable.release-notes-v1"]}
    env_clear = _setup_skills_env(tmp_path / "clear_ok", coding_agent_config=json.dumps(cfg_with_skills, indent=2) + "\n")
    res_clear = draft_change.draft_change(
        action="draft_skill_version",
        env=ENV,
        change_id="skills-clear",
        base_release=env_clear["base_release"],
        installed_digest=env_clear["installed_digest"],
        edits_json=json.dumps({"mode": "set_enabled_skills", "names": []}),
        releases_volume=env_clear["releases_volume"],
        inputs_volume=env_clear["inputs_volume"],
        changes_volume=env_clear["changes_volume"],
    )
    assert res_clear["ok"] is True
    cleared_doc = json.loads(
        (env_clear["changes_volume"] / "skills-clear" / "files" / "config" / ENV / "coding-agent-config.json").read_text("utf-8")
    )
    assert cleared_doc["skills"] == {"names": []}

    # 3. Unchanged set_enabled_skills -> refused ("nothing to draft")
    with pytest.raises(RuntimeError, match="nothing to draft"):
        draft_change.draft_change(
            action="draft_skill_version",
            env=ENV,
            change_id="skills-noop",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({"mode": "set_enabled_skills", "names": []}),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # 4. Bad FQN formats, wrong catalog, duplicate entries, and non-existent skill version refused
    for bad_names, expected in (
        (["other_cat.cap_skills_stable.release-notes-v1"], "not in installed catalog"),
        (["test_cat.cap_skills_candidate.release-notes-v1"], "schema"),
        (["test_cat.cap_skills_stable.release-notes"], "must match"),
        (["test_cat.cap_skills_stable.release_notes-v1"], "must match"),
        (["test_cat.cap_skills_stable.release-notes-v0"], "must match"),
        (["test_cat.cap_skills_stable.release-notes-v01"], "must match"),
        (["test_cat.cap_skills_stable.release-notes-v1000"], "must match"),
        (["only.two"], "must match"),
        (["test_cat.cap_skills_stable.release-notes-v1", "test_cat.cap_skills_stable.release-notes-v1"], "duplicate"),
        (["test_cat.cap_skills_stable.no-such-skill-v1"], "has no skills/no-such-skill/v1/no-such-skill/SKILL.md"),
    ):
        with pytest.raises(ValueError, match=expected):
            draft_change.draft_change(
                action="draft_skill_version",
                env=ENV,
                change_id="skills-bad-fqn",
                base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"],
                edits_json=json.dumps({"mode": "set_enabled_skills", "names": bad_names}),
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"],
            )

    # 5. Empty installed_digest refused
    with pytest.raises(ValueError, match="installed_digest is required for draft_skill_version"):
        draft_change.draft_change(
            action="draft_skill_version",
            env=ENV,
            change_id="skills-empty-digest",
            base_release=env_dirs["base_release"],
            installed_digest="",
            edits_json=json.dumps(enable_payload),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )

    # 6. kit.yaml readback tripwire for draft_skill_version
    orig_write_text = Path.write_text

    def _tamper_kit(self: Path, data: str, *args: Any, **kwargs: Any) -> int:
        out_len = orig_write_text(self, data, *args, **kwargs)
        if self.name == "coding-agent-config.json":
            sibling_kit = self.parent / "kit.yaml"
            orig_write_text(sibling_kit, sibling_kit.read_text("utf-8") + "# tampered\n", encoding="utf-8")
        return out_len

    monkeypatch.setattr(Path, "write_text", _tamper_kit)
    with pytest.raises(ValueError, match="draft_skill_version must not modify kit.yaml"):
        draft_change.draft_change(
            action="draft_skill_version",
            env=ENV,
            change_id="skills-kit-tamper",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps(enable_payload),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )


def test_skill_text_invisible_chars_shared_fixture(tmp_path: Path) -> None:
    """Two-tier invisible-character rule matches shared Python/TS parity fixture exactly."""
    fixture_path = Path(__file__).resolve().parent / "fixtures" / "skill-text-invisible-cases.json"
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))

    for case in fixture["allowed"]:
        fm = draft_change.validate_skill_markdown_bytes(case["text"].encode("utf-8"))
        assert fm["name"]

    for case in fixture["refused"]:
        with pytest.raises(ValueError) as exc_info:
            draft_change.validate_skill_markdown_bytes(case["text"].encode("utf-8"))
        msg = str(exc_info.value)
        assert case["expected_codepoint"] in msg, f"{case['id']}: missing {case['expected_codepoint']} in {msg!r}"
        assert f"line {case['expected_line']}" in msg, f"{case['id']}: missing line {case['expected_line']} in {msg!r}"

    # Also verify end-to-end draft_skill_version allows Persian ZWNJ and compound emoji ZWJ
    env_dirs = _setup_skills_env(tmp_path)
    persian_case = next(c for c in fixture["allowed"] if c["id"] == "persian_zwnj")
    _, manifest = _stage_skill_files(
        env_dirs["sessions_volume"],
        {"SKILL.md": persian_case["text"].encode("utf-8")},
        staging_id="stg-abababababababababababab",
    )
    res = draft_change.draft_change(
        action="draft_skill_version",
        env=ENV,
        change_id="skill-persian-zwnj",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "mode": "stage_version",
            "staging_user_hash": SAMPLE_USER_HASH,
            "staging_id": "stg-abababababababababababab",
            "skill_name": "persian-skill",
            "version": 1,
            "files_manifest": manifest,
            "register_in_config": False,
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        sessions_volume=env_dirs["sessions_volume"],
    )
    assert res["ok"] is True


def test_draft_skill_version_fresh_install_no_existing_skills(tmp_path: Path) -> None:
    """Fresh install, no data: stages the very first v1 skill when zero skills exist in release, inputs, or config."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "sessions"
    for d in (releases_vol, inputs_vol, changes_vol, sessions_vol):
        d.mkdir(parents=True, exist_ok=True)

    # Release zip with ZERO skills/ files
    base_release = _make_full_release_zip(releases_vol, extra_entries={})
    cac_doc = json.loads(_default_realistic_coding_agent_config())
    cac_doc.pop("skills", None)
    files: dict[str, bytes] = {
        f"config/{ENV}/kit.yaml": _default_realistic_kit_yaml().encode("utf-8"),
        f"config/{ENV}/coding-agent-config.json": (json.dumps(cac_doc, indent=2) + "\n").encode("utf-8"),
        f"config/{ENV}/kill-switch.json": _default_realistic_kill_switch().encode("utf-8"),
        f"config/{ENV}/client.json": b'{"claude_code": "2.1.312", "codex": "0.166.0"}\n',
    }
    manifest_bytes = "".join(f"100644 {_sha256(files[p])} {p}\n" for p in sorted(files)).encode("utf-8")
    digest = _sha256(manifest_bytes)
    installed_dir = inputs_vol / ENV / digest
    for rel, data in files.items():
        p = installed_dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    (installed_dir / "INPUTS").write_bytes(manifest_bytes)

    first_md = _make_skill_md_bytes("first-skill", "First workspace skill", "# First Skill\n\nInstructions.\n")
    _, manifest = _stage_skill_files(sessions_vol, {"SKILL.md": first_md}, staging_id="stg-000000000000000000000001")
    res = draft_change.draft_change(
        action="draft_skill_version",
        env=ENV,
        change_id="fresh-install-first-skill",
        base_release=base_release,
        installed_digest=digest,
        edits_json=json.dumps({
            "mode": "stage_version",
            "staging_user_hash": SAMPLE_USER_HASH,
            "staging_id": "stg-000000000000000000000001",
            "skill_name": "first-skill",
            "version": 1,
            "files_manifest": manifest,
            "register_in_config": True,
            "skills_schema": "cap_skills_stable",
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
    )
    assert res["ok"] is True
    assert res["files"] == [
        f"modify config/{ENV}/coding-agent-config.json",
        "add skills/first-skill/v1/first-skill/SKILL.md",
    ]
    drafted_cfg = json.loads(
        (changes_vol / "fresh-install-first-skill" / "files" / "config" / ENV / "coding-agent-config.json").read_text(
            encoding="utf-8"
        )
    )
    assert drafted_cfg["skills"]["names"] == ["test_cat.cap_skills_stable.first-skill-v1"]


def test_draft_skill_version_cleans_up_staged_dir_on_success_and_refusal(tmp_path: Path) -> None:
    """cap-draft-change deletes _skills_staging/<user_hash>/<staging_id>/ in finally on both success and refusal."""
    env_dirs = _setup_skills_env(tmp_path)
    valid_md = _make_skill_md_bytes("cleanup-skill", "Cleanup test", "# Cleanup\n\nBody.\n")

    # 1. Success path deletes staged_dir
    sid_ok = "stg-111111111111111111111111"
    staged_ok, manifest_ok = _stage_skill_files(env_dirs["sessions_volume"], {"SKILL.md": valid_md}, staging_id=sid_ok)
    assert staged_ok.is_dir()
    res = draft_change.draft_change(
        action="draft_skill_version",
        env=ENV,
        change_id="skill-cleanup-ok",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "mode": "stage_version",
            "staging_user_hash": SAMPLE_USER_HASH,
            "staging_id": sid_ok,
            "skill_name": "cleanup-skill",
            "version": 1,
            "files_manifest": manifest_ok,
            "register_in_config": False,
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        sessions_volume=env_dirs["sessions_volume"],
    )
    assert res["ok"] is True
    assert not staged_ok.exists()

    # 1b. Separate staging_volume (upload_inbox) reads & deletes strictly from upload_inbox (not sessions_volume)
    inbox_vol = tmp_path / "upload_inbox"
    inbox_vol.mkdir()
    sid_inbox = "stg-333333333333333333333333"
    staged_inbox, manifest_inbox = _stage_skill_files(inbox_vol, {"SKILL.md": valid_md}, staging_id=sid_inbox)
    decoy_sessions, _ = _stage_skill_files(env_dirs["sessions_volume"], {"SKILL.md": b"decoy"}, staging_id=sid_inbox)
    res_inbox = draft_change.draft_change(
        action="draft_skill_version",
        env=ENV,
        change_id="skill-cleanup-inbox-ok",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "mode": "stage_version",
            "staging_user_hash": SAMPLE_USER_HASH,
            "staging_id": sid_inbox,
            "skill_name": "cleanup-skill",
            "version": 1,
            "files_manifest": manifest_inbox,
            "register_in_config": False,
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        sessions_volume=env_dirs["sessions_volume"],
        staging_volume=inbox_vol,
    )
    assert res_inbox["ok"] is True
    assert not staged_inbox.exists()
    assert decoy_sessions.exists()  # sessions_volume untouched when staging_volume is set

    # 2. Refusal path (e.g., SHA-256 mismatch) ALSO deletes staged_dir in finally
    sid_bad = "stg-222222222222222222222222"
    staged_bad, manifest_bad = _stage_skill_files(env_dirs["sessions_volume"], {"SKILL.md": valid_md}, staging_id=sid_bad)
    manifest_bad["SKILL.md"] = "0" * 64
    assert staged_bad.is_dir()
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        draft_change.draft_change(
            action="draft_skill_version",
            env=ENV,
            change_id="skill-cleanup-refused",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "mode": "stage_version",
                "staging_user_hash": SAMPLE_USER_HASH,
                "staging_id": sid_bad,
                "skill_name": "cleanup-skill",
                "version": 1,
                "files_manifest": manifest_bad,
                "register_in_config": False,
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            sessions_volume=env_dirs["sessions_volume"],
        )
    assert not staged_bad.exists()


def test_skill_segment_regex_and_total_size_parity_b4_p4(tmp_path: Path) -> None:
    """B4 + P4 parity: SKILL_FILE_SEGMENT_RE and MAX_SKILL_TOTAL_BYTES (2 MiB exact vs +1) match TS."""
    assert draft_change.SKILL_FILE_SEGMENT_RE.pattern == r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$"
    for ok_seg in ("SKILL.md", "a", "ref_1-b.md", "a" * 64):
        assert draft_change.SKILL_FILE_SEGMENT_RE.fullmatch(ok_seg) is not None
    for bad_seg in ("", ".hidden", "-dash", "a" * 65, "bad space", "bad:colon", "a\u00e9"):
        assert draft_change.SKILL_FILE_SEGMENT_RE.fullmatch(bad_seg) is None
        with pytest.raises(ValueError):
            draft_change._validate_skill_extra_rel_path(f"refs/{bad_seg}", "parity_b4")

    assert draft_change.MAX_SKILL_TOTAL_BYTES == 2 * 1024 * 1024 == 2097152
    env_dirs = _setup_skills_env(tmp_path)
    header = b'---\nname: big-skill\ndescription: "2 MiB parity"\n---\n\n'
    file_size = draft_change.MAX_SKILL_FILE_BYTES  # 262144
    files_2mib: dict[str, bytes] = {
        "SKILL.md": header + b"x" * (file_size - len(header)),
    }
    for i in range(1, 8):
        files_2mib[f"refs/part-{i}.txt"] = b"y" * file_size
    assert sum(len(v) for v in files_2mib.values()) == draft_change.MAX_SKILL_TOTAL_BYTES

    _, manifest_ok = _stage_skill_files(env_dirs["sessions_volume"], files_2mib, staging_id="stg-333333333333333333333333")
    res = draft_change.draft_change(
        action="draft_skill_version",
        env=ENV,
        change_id="skill-exact-2mib",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps({
            "mode": "stage_version",
            "staging_user_hash": SAMPLE_USER_HASH,
            "staging_id": "stg-333333333333333333333333",
            "skill_name": "big-skill",
            "version": 1,
            "files_manifest": manifest_ok,
            "register_in_config": False,
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        sessions_volume=env_dirs["sessions_volume"],
    )
    assert res["ok"] is True

    files_over = dict(files_2mib)
    files_over["refs/extra-1b.txt"] = b"z"
    _, manifest_over = _stage_skill_files(env_dirs["sessions_volume"], files_over, staging_id="stg-444444444444444444444444")
    with pytest.raises(ValueError, match="exceeds maximum allowed size of 2097152 bytes"):
        draft_change.draft_change(
            action="draft_skill_version",
            env=ENV,
            change_id="skill-over-2mib",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({
                "mode": "stage_version",
                "staging_user_hash": SAMPLE_USER_HASH,
                "staging_id": "stg-444444444444444444444444",
                "skill_name": "big-skill",
                "version": 2,
                "files_manifest": manifest_over,
                "register_in_config": False,
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            sessions_volume=env_dirs["sessions_volume"],
        )


def test_skill_text_cases_shared_fixture_parity_with_ext5() -> None:
    """Ext 5 / Family C shared-fixture fold-in (2026-12-01 17:52Z): draft_change._find_forbidden_skill_char
    agrees with ops/cap_kit_ops/skills_publish.py on every allowed and refused case in skill-text-cases.json."""
    fixture_path = Path(__file__).resolve().parent / "fixtures" / "skill-text-cases.json"
    data = json.loads(fixture_path.read_text(encoding="utf-8"))
    assert len(data["allowed"]) > 0 and len(data["refused"]) > 0
    for case in data["allowed"]:
        got = draft_change._find_forbidden_skill_char(case["text"], allow_newlines_and_tabs=True)
        assert got is None, f"allowed case {case['id']} was refused: {got}"
    for case in data["refused"]:
        got = draft_change._find_forbidden_skill_char(case["text"], allow_newlines_and_tabs=True)
        assert got is not None, f"refused case {case['id']} was allowed"
        codepoint, line_no = got
        assert codepoint == case["expected_codepoint"], f"{case['id']}: got {codepoint}, expected {case['expected_codepoint']}"
        assert line_no == case["expected_line"], f"{case['id']}: got line {line_no}, expected {case['expected_line']}"


# ==============================================================================
# Release L Item (9): adopt covers_* metadata & per-part rollback_part tests
# ==============================================================================


def _write_snapshot_dir(
    inputs_vol: Path,
    *,
    env: str = ENV,
    kit_yaml: str | None = None,
    coding_agent_config: str | None = None,
    kill_switch: str | None = None,
    client_json: str = '{"claude_code": "2.1.312", "codex": "0.166.0", "policy_tiers": ["standard"]}\n',
    extra_files: dict[str, bytes] | None = None,
) -> tuple[Path, str]:
    files: dict[str, bytes] = {
        f"config/{env}/kit.yaml": (kit_yaml if kit_yaml is not None else _default_realistic_kit_yaml()).encode("utf-8"),
        f"config/{env}/coding-agent-config.json": (
            coding_agent_config if coding_agent_config is not None else _default_realistic_coding_agent_config()
        ).encode("utf-8"),
        f"config/{env}/kill-switch.json": (
            kill_switch if kill_switch is not None else _default_realistic_kill_switch()
        ).encode("utf-8"),
        f"config/{env}/client.json": client_json.encode("utf-8"),
    }
    if extra_files:
        files.update(extra_files)
    manifest_bytes = "".join(f"100644 {_sha256(files[p])} {p}\n" for p in sorted(files)).encode("utf-8")
    digest = _sha256(manifest_bytes)
    snap_dir = inputs_vol / env / digest
    for rel, data in files.items():
        p = snap_dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    (snap_dir / "INPUTS").write_bytes(manifest_bytes)
    return snap_dir, digest


def test_adopt_writes_covers_metadata_via_args_edits_json_and_cli(tmp_path: Path) -> None:
    """Adopt writes validated covers_skills, covers_mcp_servers, covers_harnesses into task.toml [metadata]."""
    import tomllib

    env_dirs = _setup_env(tmp_path)
    # Case 1: task.toml initially has NO [metadata] table; pass via edits_json (as cap-draft-change Job does).
    res1 = draft_change.draft_change(
        action="adopt",
        env=ENV,
        change_id="adopt-covers-json",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        sessions_volume=env_dirs["sessions_volume"],
        primary_example_id="ex-1",
        gen_id="gen-1",
        task_repo="custom",
        task_slug="covers-task-1",
        suite_name="own-work",
        work_type="bugfix",
        edits_json=json.dumps({
            "covers_skills": ["release-notes", "release-notes"],
            "covers_mcp_servers": ["system.ai.genie_one_mcp"],
            "covers_harnesses": ["claude-code", "codex"],
        }),
    )
    assert res1["ok"] is True
    toml1 = (
        env_dirs["changes_volume"]
        / "adopt-covers-json"
        / "files"
        / "evals"
        / "harbor"
        / "tasks"
        / "custom"
        / "covers-task-1"
        / "task.toml"
    )
    parsed1 = tomllib.loads(toml1.read_text(encoding="utf-8"))
    assert parsed1["metadata"]["covers_skills"] == ["release-notes"]
    assert parsed1["metadata"]["covers_mcp_servers"] == ["system.ai.genie_one_mcp"]
    assert parsed1["metadata"]["covers_harnesses"] == ["claude-code", "codex"]

    # Case 2: task.toml ALREADY has [metadata] fields -> preserves existing keys and updates covers_* via CLI flags.
    gen2 = _make_passed_gen_dir(env_dirs["sessions_volume"], example_id="ex-2", gen_id="gen-2")
    (gen2 / "task" / "task.toml").write_text(
        '[task]\nname = "sample-task-2"\n\n[metadata]\nwork_type = "sql"\ncovers_skills = ["old-skill"]\n\n[agent]\ntimeout_sec = 300.0\n',
        encoding="utf-8",
    )
    ret = draft_change.main([
        "--env", ENV,
        "--releases-volume", str(env_dirs["releases_volume"]),
        "--inputs-volume", str(env_dirs["inputs_volume"]),
        "--changes-volume", str(env_dirs["changes_volume"]),
        "--sessions-volume", str(env_dirs["sessions_volume"]),
        "--action", "adopt",
        "--change-id", "adopt-covers-cli",
        "--base-release", env_dirs["base_release"],
        "--installed-digest", env_dirs["installed_digest"],
        "--primary-example-id", "ex-2",
        "--gen-id", "gen-2",
        "--task-repo", "custom",
        "--task-slug", "covers-task-2",
        "--suite-name", "own-work",
        "--work-type", "sql",
        "--covers-skills", "sql-lint,query-tuning",
        "--covers-mcp-servers", "system.ai.dbsql",
        "--covers-harnesses", "claude-code",
    ])
    assert ret is None
    toml2 = (
        env_dirs["changes_volume"]
        / "adopt-covers-cli"
        / "files"
        / "evals"
        / "harbor"
        / "tasks"
        / "custom"
        / "covers-task-2"
        / "task.toml"
    )
    parsed2 = tomllib.loads(toml2.read_text(encoding="utf-8"))
    assert parsed2["metadata"]["work_type"] == "sql"
    assert parsed2["metadata"]["covers_skills"] == ["sql-lint", "query-tuning"]
    assert parsed2["metadata"]["covers_mcp_servers"] == ["system.ai.dbsql"]
    assert parsed2["metadata"]["covers_harnesses"] == ["claude-code"]
    assert parsed2["agent"]["timeout_sec"] == 300.0


@pytest.mark.parametrize(
    ("bad_field", "bad_list", "expected_err"),
    [
        ("covers_skills", ["${CAP_TRIAL_SECRET}"], r"\$\{"),
        ("covers_mcp_servers", ["system.ai.${SECRET}"], r"\$\{"),
        ("covers_harnesses", ["claude-${ENV}"], r"\$\{"),
        ("covers_skills", ["../escape"], "forbidden"),
        ("covers_skills", ["UpperSkill"], "invalid covers_skills"),
        ("covers_skills", ["release-notes\ninjected = 1"], "control characters"),
        ("covers_mcp_servers", ["bad/mcp"], "forbidden"),
        ("covers_harnesses", ["claude.code"], "invalid covers_harnesses"),
    ],
)
def test_adopt_covers_metadata_refuses_template_injection_and_bad_identifiers(
    tmp_path: Path, bad_field: str, bad_list: list[str], expected_err: str,
) -> None:
    env_dirs = _setup_env(tmp_path)
    kwargs: dict[str, Any] = {
        "action": "adopt",
        "env": ENV,
        "change_id": "adopt-bad-covers",
        "base_release": env_dirs["base_release"],
        "installed_digest": env_dirs["installed_digest"],
        "releases_volume": env_dirs["releases_volume"],
        "inputs_volume": env_dirs["inputs_volume"],
        "changes_volume": env_dirs["changes_volume"],
        "sessions_volume": env_dirs["sessions_volume"],
        "primary_example_id": "ex-1",
        "gen_id": "gen-1",
        "task_repo": "custom",
        "task_slug": "sample-task",
        "suite_name": "own-work",
        "work_type": "bugfix",
        bad_field: bad_list,
    }
    with pytest.raises(ValueError, match=expected_err):
        draft_change.draft_change(**kwargs)
    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_rollback_part_happy_paths_preserve_unrelated_parts(tmp_path: Path) -> None:
    """Verify surgical single-part rollback across mcp_servers, kill_switch, skills, client_pins, model_service, coding_agent_config."""
    skill_v1_md = b"---\nname: \"rel-notes\"\ndescription: \"v1\"\n---\n# v1\n"
    skill_v2_md = b"---\nname: \"rel-notes\"\ndescription: \"v2\"\n---\n# v2\n"

    env_dirs = _setup_inputs_env(tmp_path)
    inputs_vol = env_dirs["inputs_volume"]

    # Historical approved snapshot (v1): MCP had dbsql + genie_one_mcp, skill was rel-notes-v1, coding_fast alive, policy_tiers=[standard, strict]
    hist_cfg = json.loads(_default_realistic_coding_agent_config())
    hist_cfg["mcp_servers"] = {"names": ["system.ai.genie_one_mcp", "system.ai.dbsql"]}
    hist_cfg["skills"] = {"names": ["test_cat.cap_skills_stable.rel-notes-v1"]}
    _, hist_digest = _write_snapshot_dir(
        inputs_vol,
        coding_agent_config=json.dumps(hist_cfg, indent=2) + "\n",
        kill_switch=_default_realistic_kill_switch(killed=[]),
        client_json='{"claude_code": "2.1.300", "codex": "0.165.0", "policy_tiers": ["standard", "strict"]}\n',
        extra_files={
            "skills/rel-notes/v1/rel-notes/SKILL.md": skill_v1_md,
        },
    )

    # Current applied snapshot (v2): dbsql removed, skill upgraded to rel-notes-v2, coding_fast killed, trace_view_days=60, policy_tiers=[standard]
    cur_kit = _default_realistic_kit_yaml().replace("trace_view_days: 30", "trace_view_days: 60")
    cur_cfg = json.loads(_default_realistic_coding_agent_config())
    cur_cfg["mcp_servers"] = {"names": ["system.ai.genie_one_mcp"]}
    cur_cfg["skills"] = {"names": ["test_cat.cap_skills_stable.rel-notes-v2"]}
    # Remove killed coding_fast from active harness model_services/defaults in current config so current state is clean
    cur_cfg["enabled_agents"][0]["config"]["models"]["model_services"] = [
        "test_cat.cap_gateway.coding_default",
        "test_cat.cap_gateway.coding_opus",
    ]
    cur_cfg["enabled_agents"][0]["config"]["default_models"] = {
        "default_model": "test_cat.cap_gateway.coding_default",
    }
    _, cur_digest = _write_snapshot_dir(
        inputs_vol,
        kit_yaml=cur_kit,
        coding_agent_config=json.dumps(cur_cfg, indent=2) + "\n",
        kill_switch=_default_realistic_kill_switch(killed=["coding_fast"]),
        client_json='{"claude_code": "2.1.312", "codex": "0.166.0", "policy_tiers": ["standard"]}\n',
        extra_files={
            "skills/rel-notes/v1/rel-notes/SKILL.md": skill_v1_md,
            "skills/rel-notes/v2/rel-notes/SKILL.md": skill_v2_md,
        },
    )

    approved = {hist_digest, cur_digest}

    # 1. Roll back single MCP server (system.ai.dbsql) -> restores dbsql WITHOUT reverting skills or kill_switch or kit.yaml!
    res_mcp = draft_change.draft_change(
        action="rollback_part",
        env=ENV,
        change_id="rb-mcp-1",
        base_release=env_dirs["base_release"],
        installed_digest=cur_digest,
        edits_json=json.dumps({
            "target_digest": hist_digest,
            "part_kind": "mcp_servers",
            "part_name": "system.ai.dbsql",
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=inputs_vol,
        changes_volume=env_dirs["changes_volume"],
        approved_digests=approved,
    )
    assert res_mcp["ok"] is True
    assert res_mcp["files"] == [f"modify config/{ENV}/coding-agent-config.json"]
    rb_mcp_cfg = json.loads(
        (env_dirs["changes_volume"] / "rb-mcp-1" / "files" / "config" / ENV / "coding-agent-config.json").read_text(encoding="utf-8")
    )
    assert rb_mcp_cfg["mcp_servers"]["names"] == ["system.ai.genie_one_mcp", "system.ai.dbsql"]
    assert rb_mcp_cfg["skills"]["names"] == ["test_cat.cap_skills_stable.rel-notes-v2"]

    # 2. Roll back skill `rel-notes` -> restores rel-notes-v1 in skills.names while keeping mcp_servers at current!
    res_skill = draft_change.draft_change(
        action="rollback_part",
        env=ENV,
        change_id="rb-skill-1",
        base_release=env_dirs["base_release"],
        installed_digest=cur_digest,
        edits_json=json.dumps({
            "target_digest": hist_digest,
            "part_kind": "skills",
            "part_name": "rel-notes",
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=inputs_vol,
        changes_volume=env_dirs["changes_volume"],
        approved_digests=approved,
    )
    assert res_skill["ok"] is True
    rb_skill_cfg = json.loads(
        (env_dirs["changes_volume"] / "rb-skill-1" / "files" / "config" / ENV / "coding-agent-config.json").read_text(encoding="utf-8")
    )
    assert rb_skill_cfg["skills"]["names"] == ["test_cat.cap_skills_stable.rel-notes-v1"]
    assert rb_skill_cfg["mcp_servers"]["names"] == ["system.ai.genie_one_mcp"]

    # 3. Roll back model_service `coding_fast` -> unkills coding_fast AND restores it to Claude model_services!
    res_svc = draft_change.draft_change(
        action="rollback_part",
        env=ENV,
        change_id="rb-svc-1",
        base_release=env_dirs["base_release"],
        installed_digest=cur_digest,
        edits_json=json.dumps({
            "target_digest": hist_digest,
            "part_kind": "model_service",
            "part_name": "coding_fast",
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=inputs_vol,
        changes_volume=env_dirs["changes_volume"],
        approved_digests=approved,
    )
    assert res_svc["ok"] is True
    rb_ks = json.loads(
        (env_dirs["changes_volume"] / "rb-svc-1" / "files" / "config" / ENV / "kill-switch.json").read_text(encoding="utf-8")
    )
    assert rb_ks["killed_model_services"] == []

    # 4. Roll back client_pins (`policy_tiers`) -> restores ["standard", "strict"] without rolling back claude_code pin!
    res_pins = draft_change.draft_change(
        action="rollback_part",
        env=ENV,
        change_id="rb-pins-1",
        base_release=env_dirs["base_release"],
        installed_digest=cur_digest,
        edits_json=json.dumps({
            "target_digest": hist_digest,
            "part_kind": "client_pins",
            "part_name": "policy_tiers",
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=inputs_vol,
        changes_volume=env_dirs["changes_volume"],
        approved_digests=approved,
    )
    assert res_pins["ok"] is True
    rb_client = json.loads(
        (env_dirs["changes_volume"] / "rb-pins-1" / "files" / "config" / ENV / "client.json").read_text(encoding="utf-8")
    )
    assert rb_client["policy_tiers"] == ["standard", "strict"]
    assert rb_client["claude_code"] == "2.1.312"


def test_rollback_part_enforces_all_five_refusals(tmp_path: Path) -> None:
    """Pin ALL 5 rollback_part refusals from plans/parts-versioning-design.md."""
    env_dirs = _setup_inputs_env(tmp_path)
    inputs_vol = env_dirs["inputs_volume"]
    cur_digest = env_dirs["installed_digest"]

    hist_cfg = json.loads(_default_realistic_coding_agent_config())
    hist_cfg["mcp_servers"] = {"names": ["system.ai.genie_one_mcp", "system.ai.dbsql"]}
    _, hist_digest = _write_snapshot_dir(
        inputs_vol,
        coding_agent_config=json.dumps(hist_cfg, indent=2) + "\n",
    )

    # --- Refusal #1: target_digest NOT found in cap_obs.change_approvals_v1 for this env ---
    with pytest.raises(ValueError, match="not found in cap_obs.change_approvals_v1"):
        draft_change.draft_change(
            action="rollback_part",
            env=ENV,
            change_id="rb-refuse-1",
            base_release=env_dirs["base_release"],
            installed_digest=cur_digest,
            edits_json=json.dumps({
                "target_digest": hist_digest,
                "part_kind": "mcp_servers",
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=inputs_vol,
            changes_volume=env_dirs["changes_volume"],
            approved_digests={cur_digest},  # hist_digest is NOT approved!
        )

    # --- Refusal #2: target_digest equals currently applied inputs_digest (and no-op slice) ---
    with pytest.raises(ValueError, match="no-op rollback refused"):
        draft_change.draft_change(
            action="rollback_part",
            env=ENV,
            change_id="rb-refuse-2a",
            base_release=env_dirs["base_release"],
            installed_digest=cur_digest,
            edits_json=json.dumps({
                "target_digest": cur_digest,
                "part_kind": "mcp_servers",
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=inputs_vol,
            changes_volume=env_dirs["changes_volume"],
            approved_digests={cur_digest, hist_digest},
        )

    # Refusal #2b: different target_digest, but target part (`kill_switch`) is identical to current -> no-op refused!
    with pytest.raises(ValueError, match="no-op rollback refused"):
        draft_change.draft_change(
            action="rollback_part",
            env=ENV,
            change_id="rb-refuse-2b",
            base_release=env_dirs["base_release"],
            installed_digest=cur_digest,
            edits_json=json.dumps({
                "target_digest": hist_digest,
                "part_kind": "kill_switch",
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=inputs_vol,
            changes_volume=env_dirs["changes_volume"],
            approved_digests={cur_digest, hist_digest},
        )

    # --- Refusal #3: target_digest's immutable inputs/<env>/<digest>/ snapshot missing or unreadable ---
    missing_digest = "f" * 64
    with pytest.raises(ValueError, match="missing or unreadable"):
        draft_change.draft_change(
            action="rollback_part",
            env=ENV,
            change_id="rb-refuse-3",
            base_release=env_dirs["base_release"],
            installed_digest=cur_digest,
            edits_json=json.dumps({
                "target_digest": missing_digest,
                "part_kind": "mcp_servers",
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=inputs_vol,
            changes_volume=env_dirs["changes_volume"],
            approved_digests={cur_digest, missing_digest},
        )

    # --- Refusal #4: restoring part produces invalid config against current live config/schema ---
    # 4a: coding_opus was removed from current extra_model_services, OR coding_fast is currently killed in kill-switch.json;
    # rolling coding_agent_config back to hist_digest (which lists coding_opus & coding_fast) MUST fail closed!
    cur_no_opus_kit = _default_realistic_kit_yaml().replace('extra_model_services: ["coding_opus"]', "extra_model_services: []")
    cur_no_opus_cfg = json.loads(_default_realistic_coding_agent_config())
    cur_no_opus_cfg["enabled_agents"][0]["config"]["models"]["model_services"] = ["test_cat.cap_gateway.coding_default"]
    cur_no_opus_cfg["enabled_agents"][0]["config"]["default_models"] = {
        "default_model": "test_cat.cap_gateway.coding_default",
    }
    _, cur_no_opus_digest = _write_snapshot_dir(
        inputs_vol,
        kit_yaml=cur_no_opus_kit,
        coding_agent_config=json.dumps(cur_no_opus_cfg, indent=2) + "\n",
        kill_switch=_default_realistic_kill_switch(killed=["coding_fast"]),
    )
    with pytest.raises(ValueError, match="invalid rollback config"):
        draft_change.draft_change(
            action="rollback_part",
            env=ENV,
            change_id="rb-refuse-4a",
            base_release=env_dirs["base_release"],
            installed_digest=cur_no_opus_digest,
            edits_json=json.dumps({
                "target_digest": hist_digest,
                "part_kind": "coding_agent_config",
                "part_name": "CODING_AGENT_CLAUDE_CODE",
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=inputs_vol,
            changes_volume=env_dirs["changes_volume"],
            approved_digests={cur_no_opus_digest, hist_digest},
        )

    # 4b: rolling client_pins back to a snapshot whose policy_tiers omits "standard" -> refused!
    _, bad_tiers_digest = _write_snapshot_dir(
        inputs_vol,
        client_json='{"claude_code": "2.1.300", "policy_tiers": ["strict"]}\n',
    )
    with pytest.raises(ValueError, match="policy_tiers must include 'standard'"):
        draft_change.draft_change(
            action="rollback_part",
            env=ENV,
            change_id="rb-refuse-4b",
            base_release=env_dirs["base_release"],
            installed_digest=cur_digest,
            edits_json=json.dumps({
                "target_digest": bad_tiers_digest,
                "part_kind": "client_pins",
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=inputs_vol,
            changes_volume=env_dirs["changes_volume"],
            approved_digests={cur_digest, bad_tiers_digest},
        )

    # --- Refusal #5: unknown/unsupported part_kind or path traversal in target_digest / part_name ---
    for bad_payload, expected_re in (
        ({"target_digest": hist_digest, "part_kind": "unknown_widget"}, "unsupported rollback part_kind"),
        ({"target_digest": "../" + "a" * 61, "part_kind": "mcp_servers"}, "path metacharacters"),
        ({"target_digest": hist_digest, "part_kind": "model_service", "part_name": "../coding_fast"}, "path metacharacters"),
        ({"target_digest": hist_digest, "part_kind": "skills", "part_name": "a/b"}, "path metacharacters"),
        ({"target_digest": hist_digest, "part_kind": "mcp_servers", "part_name": "system..ai.dbsql"}, "path metacharacters"),
    ):
        with pytest.raises(ValueError, match=expected_re):
            draft_change.draft_change(
                action="rollback_part",
                env=ENV,
                change_id="rb-refuse-5",
                base_release=env_dirs["base_release"],
                installed_digest=cur_digest,
                edits_json=json.dumps(bad_payload),
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=inputs_vol,
                changes_volume=env_dirs["changes_volume"],
                approved_digests={cur_digest, hist_digest},
            )

    assert list(env_dirs["changes_volume"].iterdir()) == []


def test_fresh_install_no_data_rollback_part_refuses_empty_approvals_and_adopt_default_covers(tmp_path: Path) -> None:
    """fresh install, no data: 0 approvals in change_approvals_v1 fails closed on rollback_part; adopt works with empty covers_*."""
    import tomllib

    env_dirs = _setup_inputs_env(tmp_path / "rb")
    _, older_digest = _write_snapshot_dir(
        env_dirs["inputs_volume"],
        kill_switch=_default_realistic_kill_switch(killed=["coding_fast"]),
    )
    # 0 approvals in change_approvals_v1 -> empty approved_digests set -> refuses cleanly!
    with pytest.raises(ValueError, match="not found in cap_obs.change_approvals_v1"):
        draft_change.draft_change(
            action="rollback_part",
            env=ENV,
            change_id="rb-fresh-empty",
            base_release=env_dirs["base_release"],
            installed_digest=env_dirs["installed_digest"],
            edits_json=json.dumps({"target_digest": older_digest, "part_kind": "kill_switch"}),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
            approved_digests=set(),
        )
    assert list(env_dirs["changes_volume"].iterdir()) == []

    # Fresh install adopt with no covers_* metadata leaves task.toml clean without inventing empty keys.
    adopt_dirs = _setup_env(tmp_path / "adopt")
    res = draft_change.draft_change(
        action="adopt",
        env=ENV,
        change_id="adopt-fresh-default",
        base_release=adopt_dirs["base_release"],
        installed_digest=adopt_dirs["installed_digest"],
        releases_volume=adopt_dirs["releases_volume"],
        inputs_volume=adopt_dirs["inputs_volume"],
        changes_volume=adopt_dirs["changes_volume"],
        sessions_volume=adopt_dirs["sessions_volume"],
        primary_example_id="ex-1",
        gen_id="gen-1",
        task_repo="custom",
        task_slug="fresh-task",
        suite_name="own-work",
        work_type="bugfix",
    )
    assert res["ok"] is True
    toml_doc = tomllib.loads(
        (
            adopt_dirs["changes_volume"]
            / "adopt-fresh-default"
            / "files"
            / "evals"
            / "harbor"
            / "tasks"
            / "custom"
            / "fresh-task"
            / "task.toml"
        ).read_text(encoding="utf-8")
    )
    assert toml_doc["task"]["name"] == "sample-task"
    assert "covers_skills" not in toml_doc.get("metadata", {})


def test_rollback_part_killed_service_direct_noop_and_new_only_system_ai(tmp_path: Path) -> None:
    """Pin P2 (_run_rollback_part direct same-digest refusal), P3 (killed-service refusal when granted), and P4 (NEW-only system.ai.* parity)."""
    env_dirs = _setup_inputs_env(tmp_path)
    inputs_vol = env_dirs["inputs_volume"]
    cur_digest = env_dirs["installed_digest"]

    # P2: _run_rollback_part directly refuses target_digest == installed_digest before touching volume files.
    with pytest.raises(ValueError, match="no-op rollback refused"):
        draft_change._run_rollback_part(
            installed=env_dirs["installed_dir"],
            inputs_volume=inputs_vol,
            release=tmp_path / "unused-release",
            out=env_dirs["changes_volume"] / "rb-direct-noop",
            env=ENV,
            change_id="rb-direct-noop",
            base_release=env_dirs["base_release"],
            installed_digest=cur_digest,
            note="",
            payload={"target_digest": cur_digest, "part_kind": "mcp_servers", "part_name": ""},
            approved_digests={cur_digest},
        )

    # P3: All services remain in extra_model_services (so granted_services passes!), while coding_fast is killed in current kill-switch.json.
    hist_with_fast_cfg = json.loads(_default_realistic_coding_agent_config())
    _, hist_with_fast_digest = _write_snapshot_dir(
        inputs_vol,
        coding_agent_config=json.dumps(hist_with_fast_cfg, indent=2) + "\n",
    )
    cur_killed_fast_cfg = json.loads(_default_realistic_coding_agent_config())
    cur_killed_fast_cfg["enabled_agents"][0]["config"]["models"]["model_services"] = [
        "test_cat.cap_gateway.coding_default",
        "test_cat.cap_gateway.coding_opus",
    ]
    cur_killed_fast_cfg["enabled_agents"][0]["config"]["default_models"] = {
        "default_model": "test_cat.cap_gateway.coding_default",
    }
    _, cur_killed_fast_digest = _write_snapshot_dir(
        inputs_vol,
        kit_yaml=_default_realistic_kit_yaml(),  # extra_model_services: ["coding_opus"] intact!
        coding_agent_config=json.dumps(cur_killed_fast_cfg, indent=2) + "\n",
        kill_switch=_default_realistic_kill_switch(killed=["coding_fast"]),
    )
    with pytest.raises(ValueError, match="currently killed in kill-switch.json"):
        draft_change.draft_change(
            action="rollback_part",
            env=ENV,
            change_id="rb-p3-killed-only",
            base_release=env_dirs["base_release"],
            installed_digest=cur_killed_fast_digest,
            edits_json=json.dumps({
                "target_digest": hist_with_fast_digest,
                "part_kind": "coding_agent_config",
                "part_name": "CODING_AGENT_CLAUDE_CODE",
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=inputs_vol,
            changes_volume=env_dirs["changes_volume"],
            approved_digests={cur_killed_fast_digest, hist_with_fast_digest},
        )

    # P4a (Allowed): Rolling coding_agent_config back to an approved target_digest that ALREADY offered a direct system.ai.* model!
    hist_sysai_cfg = json.loads(_default_realistic_coding_agent_config())
    hist_sysai_cfg["enabled_agents"][0]["config"]["models"]["model_services"].append(
        "system.ai.databricks-claude-sonnet-4-5"
    )
    _, hist_sysai_digest = _write_snapshot_dir(
        inputs_vol,
        coding_agent_config=json.dumps(hist_sysai_cfg, indent=2) + "\n",
    )
    res_p4_restore = draft_change.draft_change(
        action="rollback_part",
        env=ENV,
        change_id="rb-p4-restore-approved-sysai",
        base_release=env_dirs["base_release"],
        installed_digest=cur_digest,
        edits_json=json.dumps({
            "target_digest": hist_sysai_digest,
            "part_kind": "coding_agent_config",
            "part_name": "CODING_AGENT_CLAUDE_CODE",
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=inputs_vol,
        changes_volume=env_dirs["changes_volume"],
        approved_digests={cur_digest, hist_sysai_digest},
    )
    assert res_p4_restore["ok"] is True
    restored_cfg = json.loads(
        (
            env_dirs["changes_volume"]
            / "rb-p4-restore-approved-sysai"
            / "files"
            / "config"
            / ENV
            / "coding-agent-config.json"
        ).read_text(encoding="utf-8")
    )
    assert "system.ai.databricks-claude-sonnet-4-5" in (
        restored_cfg["enabled_agents"][0]["config"]["models"]["model_services"]
    )

    # P4b (Allowed): Rolling mcp_servers back when current applied config ALREADY has a direct system.ai.* model preserves it!
    cur_with_sysai_cfg = copy.deepcopy(hist_sysai_cfg)
    cur_with_sysai_cfg["mcp_servers"] = {"names": ["system.ai.genie_one_mcp", "system.ai.dbsql"]}
    _, cur_with_sysai_digest = _write_snapshot_dir(
        inputs_vol,
        coding_agent_config=json.dumps(cur_with_sysai_cfg, indent=2) + "\n",
    )
    res_p4_preserve = draft_change.draft_change(
        action="rollback_part",
        env=ENV,
        change_id="rb-p4-preserve-cur-sysai",
        base_release=env_dirs["base_release"],
        installed_digest=cur_with_sysai_digest,
        edits_json=json.dumps({
            "target_digest": cur_digest,
            "part_kind": "mcp_servers",
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=inputs_vol,
        changes_volume=env_dirs["changes_volume"],
        approved_digests={cur_with_sysai_digest, cur_digest},
    )
    assert res_p4_preserve["ok"] is True

    # P4c (Refused): Introducing a NEW direct system.ai.* ref NOT present in approved target/current config is refused!
    rel_dir = tmp_path / "extracted_rel"
    draft_change._extract_verified_release(env_dirs["releases_volume"], env_dirs["base_release"], rel_dir)
    rel_changes = draft_change._load_verified_changes_module(rel_dir)
    rel_cac = draft_change._load_verified_coding_agent_config_module(rel_dir)
    defined_svcs = draft_change._load_effective_defined_services(rel_dir, env_dirs["installed_dir"], ENV)
    rel_paths = rel_changes.release_paths_of(rel_dir)
    _, kit_doc = draft_change._read_plain_kit_yaml(env_dirs["installed_dir"] / "config" / ENV / "kit.yaml", rel_changes)
    ks_doc = json.loads((env_dirs["installed_dir"] / "config" / ENV / "kill-switch.json").read_text(encoding="utf-8"))
    client_doc = json.loads((env_dirs["installed_dir"] / "config" / ENV / "client.json").read_text(encoding="utf-8"))
    unapproved_sysai_cfg = copy.deepcopy(hist_sysai_cfg)

    with pytest.raises(ValueError, match="introduces unapproved direct system.ai model"):
        draft_change._validate_merged_rollback_tree(
            edited=env_dirs["installed_dir"],
            env=ENV,
            old_kit=kit_doc,
            new_kit=kit_doc,
            new_ks=ks_doc,
            new_cfg=unapproved_sysai_cfg,
            new_client=client_doc,
            defined_services=defined_svcs,
            release_paths=rel_paths,
            new_tree_paths=set(),
            rel_changes=rel_changes,
            rel_cac=rel_cac,
            allowed_system_ai_refs=frozenset(),
        )

    # M13: smart_defaults introducing a NEW unapproved system.ai.* model on rollback is refused!
    unapproved_smart_cfg = json.loads(_default_realistic_coding_agent_config())
    unapproved_smart_cfg["smart_defaults"] = {
        "tiers": [{"tier": "default", "recommended_model": "system.ai.databricks-unapproved-tier"}]
    }
    with pytest.raises(ValueError, match="introduces unapproved direct system.ai model"):
        draft_change._validate_merged_rollback_tree(
            edited=env_dirs["installed_dir"],
            env=ENV,
            old_kit=kit_doc,
            new_kit=kit_doc,
            new_ks=ks_doc,
            new_cfg=unapproved_smart_cfg,
            new_client=client_doc,
            defined_services=defined_svcs,
            release_paths=rel_paths,
            new_tree_paths=set(),
            rel_changes=rel_changes,
            rel_cac=rel_cac,
            allowed_system_ai_refs=frozenset(),
        )

    malformed_sysai_cfg = json.loads(_default_realistic_coding_agent_config())
    malformed_sysai_cfg["enabled_agents"][0]["config"]["models"]["model_services"].append("system.ai..bad")
    with pytest.raises(ValueError, match="not a valid system.ai.<model> FQN"):
        draft_change._validate_merged_rollback_tree(
            edited=env_dirs["installed_dir"],
            env=ENV,
            old_kit=kit_doc,
            new_kit=kit_doc,
            new_ks=ks_doc,
            new_cfg=malformed_sysai_cfg,
            new_client=client_doc,
            defined_services=defined_svcs,
            release_paths=rel_paths,
            new_tree_paths=set(),
            rel_changes=rel_changes,
            rel_cac=rel_cac,
            allowed_system_ai_refs={("agent:CODING_AGENT_CLAUDE_CODE", "system.ai..bad")},
        )


def test_rollback_part_spark_approvals_read_path_and_unicode_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Pin P5 (Spark approvals table read path with tree_inputs & base_inputs) and Item #7 (full Cc/Cf/Co/Tag Unicode guard)."""
    import sys
    import types

    env_dirs = _setup_inputs_env(tmp_path)
    inputs_vol = env_dirs["inputs_volume"]
    cur_digest = env_dirs["installed_digest"]

    hist_cfg = json.loads(_default_realistic_coding_agent_config())
    hist_cfg["mcp_servers"] = {"names": ["system.ai.genie_one_mcp", "system.ai.dbsql"]}
    _, hist_digest = _write_snapshot_dir(
        inputs_vol,
        coding_agent_config=json.dumps(hist_cfg, indent=2) + "\n",
    )

    class _Expr:
        def __init__(self, fn):
            self._fn = fn

        def __eq__(self, other):  # type: ignore[override]
            other_fn = other._fn if isinstance(other, _Expr) else (lambda _r: other)
            return _Expr(lambda r: self._fn(r) == other_fn(r))

        def __and__(self, other):
            return _Expr(lambda r: bool(self._fn(r)) and bool(other._fn(r)))

        def __or__(self, other):
            return _Expr(lambda r: bool(self._fn(r)) or bool(other._fn(r)))

    class _FakeDF:
        def __init__(self, rows: list[dict[str, str]]):
            self._rows = list(rows)

        def filter(self, expr: _Expr) -> _FakeDF:
            return _FakeDF([r for r in self._rows if expr._fn(r)])

        def limit(self, n: int) -> _FakeDF:
            return _FakeDF(self._rows[:n])

        def collect(self) -> list[dict[str, str]]:
            return list(self._rows)

    stored_rows: list[dict[str, str]] = []
    queried_tables: list[str] = []

    fake_spark = types.SimpleNamespace(
        table=lambda tbl: (queried_tables.append(tbl) or _FakeDF(stored_rows)),
    )
    fake_session_cls = types.SimpleNamespace(
        builder=types.SimpleNamespace(getOrCreate=lambda: fake_spark),
    )
    fake_functions = types.SimpleNamespace(
        col=lambda name: _Expr(lambda r: r.get(name)),
        lit=lambda val: _Expr(lambda _r: val),
    )
    fake_sql_mod = types.ModuleType("pyspark.sql")
    fake_sql_mod.SparkSession = fake_session_cls  # type: ignore[attr-defined]
    fake_sql_mod.functions = fake_functions  # type: ignore[attr-defined]
    fake_pyspark_mod = types.ModuleType("pyspark")
    fake_pyspark_mod.sql = fake_sql_mod  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "pyspark", fake_pyspark_mod)
    monkeypatch.setitem(sys.modules, "pyspark.sql", fake_sql_mod)
    monkeypatch.setitem(sys.modules, "pyspark.sql.functions", fake_functions)

    approvals_tbl = "test_cat.cap_obs.change_approvals_v1"

    # P5a: Empty Spark table (df.collect() == []) -> MUST raise ValueError!
    with pytest.raises(ValueError, match="not found in test_cat.cap_obs.change_approvals_v1"):
        draft_change.draft_change(
            action="rollback_part",
            env=ENV,
            change_id="rb-spark-empty",
            base_release=env_dirs["base_release"],
            installed_digest=cur_digest,
            edits_json=json.dumps({"target_digest": hist_digest, "part_kind": "mcp_servers"}),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=inputs_vol,
            changes_volume=env_dirs["changes_volume"],
            approvals_table=approvals_tbl,
            approved_digests=None,
        )
    assert queried_tables == [approvals_tbl]

    # P5b: Approved via base_inputs in Spark table -> succeeds!
    stored_rows.append({"env": ENV, "tree_inputs": cur_digest, "base_inputs": hist_digest})
    res_spark_base = draft_change.draft_change(
        action="rollback_part",
        env=ENV,
        change_id="rb-spark-base-ok",
        base_release=env_dirs["base_release"],
        installed_digest=cur_digest,
        edits_json=json.dumps({"target_digest": hist_digest, "part_kind": "mcp_servers"}),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=inputs_vol,
        changes_volume=env_dirs["changes_volume"],
        approvals_table=approvals_tbl,
        approved_digests=None,
    )
    assert res_spark_base["ok"] is True

    # Item #7: Full Family A v5 Unicode guard (Cc, Cf, Co, U+2028/2029, Tag) on rollback part_name & config!
    for bad_char in ("\x00", "\x9f", "\u200b", "\u202e", "\u2028", "\uf8ff", "\U000f0000", "\U000e0041"):
        with pytest.raises(ValueError, match="forbidden Unicode character"):
            draft_change._parse_rollback_part_payload(
                edits_json=json.dumps({
                    "target_digest": hist_digest,
                    "part_kind": "skills",
                    "part_name": f"rel{bad_char}notes",
                })
            )

    # Snapshot containing bidi Cf / Private Use Co / Tag in config -> refused by _run_rollback_part!
    bad_unicode_cfg = copy.deepcopy(hist_cfg)
    bad_unicode_cfg["enabled_agents"][0]["config"]["http_headers"] = {"X-Tag": "val\u202e"}
    _, bad_unicode_digest = _write_snapshot_dir(
        inputs_vol,
        coding_agent_config=json.dumps(bad_unicode_cfg, indent=2) + "\n",
    )
    stored_rows.append({"env": ENV, "tree_inputs": bad_unicode_digest, "base_inputs": cur_digest})
    with pytest.raises(ValueError, match="forbidden Unicode character U\\+202E"):
        draft_change.draft_change(
            action="rollback_part",
            env=ENV,
            change_id="rb-unicode-bidi-refused",
            base_release=env_dirs["base_release"],
            installed_digest=cur_digest,
            edits_json=json.dumps({"target_digest": bad_unicode_digest, "part_kind": "coding_agent_config"}),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=inputs_vol,
            changes_volume=env_dirs["changes_volume"],
            approvals_table=approvals_tbl,
            approved_digests=None,
        )


def test_rollback_part_skills_family_c_unicode_scan(tmp_path: Path) -> None:
    """Blocking #2: rolled-back SKILL.md is scanned with Family C's two-tier Unicode rule (Tag refused, ZWJ allowed)."""
    env_dirs = _setup_inputs_env(tmp_path)
    inputs_vol = env_dirs["inputs_volume"]

    cur_cfg = json.loads(_default_realistic_coding_agent_config())
    cur_cfg["skills"] = {"names": ["test_cat.cap_skills_stable.my-skill-v2"]}
    _, cur_digest = _write_snapshot_dir(
        inputs_vol,
        coding_agent_config=json.dumps(cur_cfg, indent=2) + "\n",
    )

    hist_cfg = json.loads(_default_realistic_coding_agent_config())
    hist_cfg["skills"] = {"names": ["test_cat.cap_skills_stable.my-skill-v1"]}

    # 1. Historical SKILL.md with Unicode Tag character (U+E0041) -> REFUSED before writing!
    tag_skill_md = "---\nname: my-skill\ndescription: Clean description\n---\nBody with tag \U000e0041 char.\n"
    _, bad_tag_digest = _write_snapshot_dir(
        inputs_vol,
        coding_agent_config=json.dumps(hist_cfg, indent=2) + "\n",
        extra_files={"skills/my-skill/v1/my-skill/SKILL.md": tag_skill_md.encode("utf-8")},
    )
    with pytest.raises(ValueError, match="forbidden invisible or control character U\\+E0041"):
        draft_change.draft_change(
            action="rollback_part",
            env=ENV,
            change_id="rb-skill-tag-refused",
            base_release=env_dirs["base_release"],
            installed_digest=cur_digest,
            edits_json=json.dumps({
                "target_digest": bad_tag_digest,
                "part_kind": "skills",
                "part_name": "my-skill",
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=inputs_vol,
            changes_volume=env_dirs["changes_volume"],
            approved_digests={cur_digest, bad_tag_digest},
        )
    assert not (env_dirs["changes_volume"] / "rb-skill-tag-refused").exists()

    # 2. Historical SKILL.md with ZWJ (U+200D) in Markdown body (YAML frontmatter stays plain per Finding 0) -> ALLOWED!
    zwj_skill_md = "---\nname: my-skill\ndescription: Multilingual and emoji\n---\nBody with ZWJ \U0001f468\u200d\U0001f4bb allowed.\n"
    _, ok_zwj_digest = _write_snapshot_dir(
        inputs_vol,
        coding_agent_config=json.dumps(hist_cfg, indent=2) + "\n",
        extra_files={"skills/my-skill/v1/my-skill/SKILL.md": zwj_skill_md.encode("utf-8")},
    )
    res_zwj = draft_change.draft_change(
        action="rollback_part",
        env=ENV,
        change_id="rb-skill-zwj-allowed",
        base_release=env_dirs["base_release"],
        installed_digest=cur_digest,
        edits_json=json.dumps({
            "target_digest": ok_zwj_digest,
            "part_kind": "skills",
            "part_name": "my-skill",
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=inputs_vol,
        changes_volume=env_dirs["changes_volume"],
        approved_digests={cur_digest, ok_zwj_digest},
    )
    assert res_zwj["ok"] is True
    assert "add skills/my-skill/v1/my-skill/SKILL.md" in res_zwj["files"]


def test_rollback_part_model_service_ignores_overlay_routing(tmp_path: Path) -> None:
    """Blocking #1: Python model_service rollback restores kit.yaml/coding-agent-config/kill-switch, NOT overlay routing."""
    env_dirs = _setup_inputs_env(tmp_path)
    inputs_vol = env_dirs["inputs_volume"]

    cur_kit = _default_realistic_kit_yaml().replace('coding_default: "Coding default"', 'coding_default: "Cur Label"')
    _, cur_digest = _write_snapshot_dir(
        inputs_vol,
        kit_yaml=cur_kit,
    )

    hist_kit = _default_realistic_kit_yaml().replace('coding_default: "Coding default"', 'coding_default: "Old Label"')
    _, hist_digest = _write_snapshot_dir(
        inputs_vol,
        kit_yaml=hist_kit,
    )

    res = draft_change.draft_change(
        action="rollback_part",
        env=ENV,
        change_id="rb-msvc-no-overlay",
        base_release=env_dirs["base_release"],
        installed_digest=cur_digest,
        edits_json=json.dumps({
            "target_digest": hist_digest,
            "part_kind": "model_service",
            "part_name": "coding_default",
        }),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=inputs_vol,
        changes_volume=env_dirs["changes_volume"],
        approved_digests={cur_digest, hist_digest},
    )
    assert res["ok"] is True
    assert not any("model_services" in f for f in res["files"])
    assert f"modify config/{ENV}/kit.yaml" in res["files"]


def test_rollback_part_model_service_shared_parity_fixture(tmp_path: Path) -> None:
    """Blocking #1: Python _run_rollback_part matches shared rollback-model-service-parity.json fixture 100%."""
    fixture_path = Path(__file__).resolve().parent / "fixtures" / "rollback-model-service-parity.json"
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    catalog = fixture["catalog"]
    env = fixture["env"]

    def _build_kit_yaml(state: dict[str, Any]) -> str:
        lines = [
            f'catalog: "{catalog}"',
            'workspace_host: "https://test.cloud.databricks.com"',
            'workspace_id: "1234567890"',
            'account_id: "00000000-0000-0000-0000-000000000001"',
            'warehouse_id: "wh11111111111111"',
            'kit_folder: "/Workspace/Users/ci-sp"',
            "model_labels:",
        ]
        for k, v in state["model_labels"].items():
            lines.append(f"  {k}: {json.dumps(v)}")
        lines.extend([
            'ci_client_id: "00000000-0000-0000-0000-000000000010"',
            'probe_client_id: "00000000-0000-0000-0000-000000000011"',
            'eval_client_id: "00000000-0000-0000-0000-000000000012"',
            'trial_client_id: "00000000-0000-0000-0000-000000000013"',
            'image_publisher_client_id: "00000000-0000-0000-0000-000000000014"',
            'provisioning_client_id: "00000000-0000-0000-0000-000000000015"',
            "bundles:",
            "  admin:",
            '    admin_user: "admin@example.com"',
            "  evals:",
            '    alert_email: "admin@example.com"',
            '    canary_pause_status: "PAUSED"',
            "terraform:",
            '  eval_job_deployers: ["users/admin@example.com"]',
            '  obs_readers: ["admin@example.com"]',
            '  eval_readers: ["admin@example.com"]',
            '  model_service_users: ["admin@example.com"]',
            f"  extra_model_services: {json.dumps(state['extra_model_services'])}",
            "  developer_owned_model_services: []",
            f'  trace_table: "{catalog}.default.unity_gateway_otel_spans"',
            '  admin_app_name: "cap-admin"',
            "  trace_view_days: 30",
        ])
        return "\n".join(lines) + "\n"

    def _build_cfg(state: dict[str, Any]) -> str:
        return json.dumps(
            {
                "default_agent": "CODING_AGENT_CLAUDE_CODE",
                "enabled_agents": [
                    {
                        "agent": "CODING_AGENT_CLAUDE_CODE",
                        "config": {
                            "models": {"model_services": state["agent_model_services"]},
                            "default_models": {"default_model": f"{catalog}.cap_gateway.coding_default"},
                        },
                    }
                ],
            },
            indent=2,
        ) + "\n"

    for idx, tc in enumerate(fixture["cases"]):
        case_root = tmp_path / f"case_{idx}_{tc['id']}"
        env_dirs = _setup_inputs_env(
            case_root,
            env=env,
            extra_release_entries={
                f"bundles/core/resources/model_services_{env}.yml": (
                    MODEL_SERVICES_DEV_YML_SRC.read_text(encoding="utf-8")
                    .replace("  dev:", f"  {env}:")
                    .encode("utf-8")
                ),
            },
        )
        inputs_vol = env_dirs["inputs_volume"]

        cur_state = tc["current"]
        tgt_state = tc["target"]
        _, cur_digest = _write_snapshot_dir(
            inputs_vol,
            env=env,
            kit_yaml=_build_kit_yaml(cur_state),
            coding_agent_config=_build_cfg(cur_state),
            kill_switch=_default_realistic_kill_switch(killed=cur_state["killed_model_services"]),
        )
        _, tgt_digest = _write_snapshot_dir(
            inputs_vol,
            env=env,
            kit_yaml=_build_kit_yaml(tgt_state),
            coding_agent_config=_build_cfg(tgt_state),
            kill_switch=_default_realistic_kill_switch(killed=tgt_state["killed_model_services"]),
        )

        expected = tc["expected"]
        if not expected["ok"]:
            with pytest.raises(ValueError, match=re.escape(expected["error_contains"])):
                draft_change.draft_change(
                    action="rollback_part",
                    env=env,
                    change_id=f"rb-parity-{idx}",
                    base_release=env_dirs["base_release"],
                    installed_digest=cur_digest,
                    edits_json=json.dumps({
                        "target_digest": tgt_digest,
                        "part_kind": "model_service",
                        "part_name": tc["part_name"],
                    }),
                    releases_volume=env_dirs["releases_volume"],
                    inputs_volume=inputs_vol,
                    changes_volume=env_dirs["changes_volume"],
                    approved_digests={cur_digest, tgt_digest},
                )
            continue

        res = draft_change.draft_change(
            action="rollback_part",
            env=env,
            change_id=f"rb-parity-{idx}",
            base_release=env_dirs["base_release"],
            installed_digest=cur_digest,
            edits_json=json.dumps({
                "target_digest": tgt_digest,
                "part_kind": "model_service",
                "part_name": tc["part_name"],
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=inputs_vol,
            changes_volume=env_dirs["changes_volume"],
            approved_digests={cur_digest, tgt_digest},
        )
        assert res["ok"] is True, tc["id"]
        assert not any("model_services" in f for f in res["files"]), tc["id"]
        touched = sorted(
            f.split(f"config/{env}/", 1)[1]
            for f in res["files"]
            if f.startswith(f"modify config/{env}/")
        )
        assert touched == expected["touched_files"], tc["id"]

        change_files_dir = env_dirs["changes_volume"] / f"rb-parity-{idx}" / "files" / "config" / env
        if expected["kill_switch_diff"] is not None:
            ks_out = json.loads((change_files_dir / "kill-switch.json").read_text(encoding="utf-8"))
            assert ks_out["killed_model_services"] == expected["kill_switch_diff"]["newValue"], tc["id"]
        if expected["extra_model_services_diff"] is not None:
            import yaml

            kit_out = yaml.safe_load((change_files_dir / "kit.yaml").read_text(encoding="utf-8"))
            assert kit_out["terraform"]["extra_model_services"] == expected["extra_model_services_diff"]["newValue"], tc["id"]

        # Fold-in (19:00Z): verify Python drafted change's access impact matches shared fixture touches_access.
        ks_changed = (
            (change_files_dir / "kill-switch.json").is_file()
            and json.loads((change_files_dir / "kill-switch.json").read_text(encoding="utf-8"))["killed_model_services"]
            != cur_state["killed_model_services"]
        )
        extra_changed = False
        if (change_files_dir / "kit.yaml").is_file():
            import yaml

            kit_out_all = yaml.safe_load((change_files_dir / "kit.yaml").read_text(encoding="utf-8"))
            extra_changed = kit_out_all["terraform"]["extra_model_services"] != cur_state["extra_model_services"]
        assert (ks_changed or extra_changed) == expected["touches_access"], tc["id"]


def test_rollback_part_skills_refuses_bidi_pua_vs_bom_and_symlinks(tmp_path: Path) -> None:
    """Should-fix #2: rolled-back skill files refuse B3 (bidi), B4 (PUA), B5 (VS), B8 (BOM), and B6 (symlinks)."""
    env_dirs = _setup_inputs_env(tmp_path)
    inputs_vol = env_dirs["inputs_volume"]

    cur_cfg = json.loads(_default_realistic_coding_agent_config())
    cur_cfg["skills"] = {"names": ["test_cat.cap_skills_stable.my-skill-v2"]}
    _, cur_digest = _write_snapshot_dir(
        inputs_vol,
        coding_agent_config=json.dumps(cur_cfg, indent=2) + "\n",
    )

    hist_cfg = json.loads(_default_realistic_coding_agent_config())
    hist_cfg["skills"] = {"names": ["test_cat.cap_skills_stable.my-skill-v1"]}
    clean_skill_md = "---\nname: my-skill\ndescription: Clean\n---\nClean body.\n"

    bad_cases: list[tuple[str, dict[str, bytes], str]] = [
        (
            "b3-bidi-skillmd",
            {"skills/my-skill/v1/my-skill/SKILL.md": "---\nname: my-skill\ndescription: Clean\n---\nBody \u202e bidi.\n".encode("utf-8")},
            "U\\+202E",
        ),
        (
            "b3-bidi-helper",
            {
                "skills/my-skill/v1/my-skill/SKILL.md": clean_skill_md.encode("utf-8"),
                "skills/my-skill/v1/my-skill/helper.py": "# helper \u202a\n".encode("utf-8"),
            },
            "U\\+202A",
        ),
        (
            "b4-pua-bmp",
            {"skills/my-skill/v1/my-skill/SKILL.md": "---\nname: my-skill\ndescription: Clean\n---\nBody \ue000 pua.\n".encode("utf-8")},
            "U\\+E000",
        ),
        (
            "b4-pua-supp",
            {
                "skills/my-skill/v1/my-skill/SKILL.md": clean_skill_md.encode("utf-8"),
                "skills/my-skill/v1/my-skill/helper.py": "# supp \U000f0000\n".encode("utf-8"),
            },
            "U\\+F0000",
        ),
        (
            "b5-vs-per-line",
            {
                "skills/my-skill/v1/my-skill/SKILL.md": (
                    "---\nname: my-skill\ndescription: Clean\n---\n"
                    + ("a\ufe0f b\ufe0f c\ufe0f d\ufe0f e\ufe0f\n")
                ).encode("utf-8"),
            },
            "U\\+FE0F",
        ),
        (
            "b5-vs-consecutive",
            {
                "skills/my-skill/v1/my-skill/SKILL.md": (
                    "---\nname: my-skill\ndescription: Clean\n---\nBody a\ufe0f\ufe0f.\n"
                ).encode("utf-8"),
            },
            "U\\+FE0F",
        ),
        (
            "b8-bom",
            {"skills/my-skill/v1/my-skill/SKILL.md": ("\ufeff" + clean_skill_md).encode("utf-8")},
            "U\\+FEFF",
        ),
    ]

    for case_id, extra_files, err_regex in bad_cases:
        _, bad_digest = _write_snapshot_dir(
            inputs_vol,
            coding_agent_config=json.dumps(hist_cfg, indent=2) + "\n",
            extra_files=extra_files,
        )
        with pytest.raises(ValueError, match=err_regex):
            draft_change.draft_change(
                action="rollback_part",
                env=ENV,
                change_id=f"rb-{case_id}",
                base_release=env_dirs["base_release"],
                installed_digest=cur_digest,
                edits_json=json.dumps({
                    "target_digest": bad_digest,
                    "part_kind": "skills",
                    "part_name": "my-skill",
                }),
                releases_volume=env_dirs["releases_volume"],
                inputs_volume=inputs_vol,
                changes_volume=env_dirs["changes_volume"],
                approved_digests={cur_digest, bad_digest},
            )
        assert not (env_dirs["changes_volume"] / f"rb-{case_id}").exists()

    # B6: symlink inside target_dir/skills/... is refused before any copy happens.
    _, sym_digest = _write_snapshot_dir(
        inputs_vol,
        coding_agent_config=json.dumps(hist_cfg, indent=2) + "\n",
        extra_files={"skills/my-skill/v1/my-skill/SKILL.md": clean_skill_md.encode("utf-8")},
    )
    sym_path = inputs_vol / ENV / sym_digest / "skills" / "my-skill" / "v1" / "my-skill" / "evil_link"
    sym_path.symlink_to("/etc/passwd")
    with pytest.raises(ValueError, match="symlink"):
        draft_change.draft_change(
            action="rollback_part",
            env=ENV,
            change_id="rb-b6-symlink",
            base_release=env_dirs["base_release"],
            installed_digest=cur_digest,
            edits_json=json.dumps({
                "target_digest": sym_digest,
                "part_kind": "skills",
                "part_name": "my-skill",
            }),
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=inputs_vol,
            changes_volume=env_dirs["changes_volume"],
            approved_digests={cur_digest, sym_digest},
        )
    assert not (env_dirs["changes_volume"] / "rb-b6-symlink").exists()


# ==============================================================================
# Narrow Ext 1: add_model_service tests (Austin's coding_opus fixture + refusals)
# ==============================================================================


def test_add_model_service_coding_opus_end_to_end(tmp_path: Path) -> None:
    """Austin's exact coding_opus fixture: overlay YAML, extra_model_services, Claude model_services, Rule #204 + Gap 71."""
    kit_no_extra = _default_realistic_kit_yaml().replace('extra_model_services: ["coding_opus"]', "extra_model_services: []")
    cfg_no_opus = json.loads(_default_realistic_coding_agent_config())
    for entry in cfg_no_opus["enabled_agents"]:
        if entry["agent"] == "CODING_AGENT_CLAUDE_CODE":
            entry["config"]["models"]["model_services"] = [
                m for m in entry["config"]["models"]["model_services"] if not m.endswith(".coding_opus")
            ]
            entry["config"]["default_models"]["default_opus_model"] = "test_cat.cap_gateway.coding_default"
    env_data = _setup_inputs_env(
        tmp_path, env="prod", kit_yaml=kit_no_extra, coding_agent_config=json.dumps(cfg_no_opus, indent=2) + "\n"
    )
    payload = json.dumps(
        {
            "service_name": "coding_opus",
            "primary_model": "system.ai.databricks-claude-opus-5-5",
            "fallback_model": "system.ai.databricks-claude-sonnet-5-5",
            "acknowledged_fallback_compatibility": True,
            "comment": "Opt-in Opus 5.5 service",
            "add_to_extra_model_services": True,
            "add_to_claude_models": True,
            "add_to_codex_models": False,
            "model_label": "Opus 5.5",
        }
    )
    res = draft_change.draft_change(
        action="add_model_service",
        env="prod",
        change_id="add-coding-opus",
        base_release=env_data["base_release"],
        installed_digest=env_data["installed_digest"],
        edits_json=payload,
        note="Add coding_opus",
        by="admin@example.com",
        releases_volume=env_data["releases_volume"],
        inputs_volume=env_data["inputs_volume"],
        changes_volume=env_data["changes_volume"],
    )
    assert res["ok"] is True
    assert res["action"] == "add_model_service"
    assert "Every developer gets this model." in res.get("warnings", [])
    assert any("adaptive thinking" in w for w in res.get("warnings", []))
    assert any("at their next ug launch" in w for w in res.get("warnings", []))

    change_dir = env_data["changes_volume"] / "add-coding-opus"
    overlay_file = change_dir / "files" / "bundles" / "core" / "resources" / "model_services_prod.yml"
    assert overlay_file.is_file()
    overlay_doc = yaml.safe_load(overlay_file.read_text(encoding="utf-8"))
    svc = overlay_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]
    assert svc["model_service_id"] == "coding_opus"
    assert svc["config"]["routing"]["destinations"][0]["pay_per_token_config"]["model"] == "models/system.ai.databricks-claude-opus-5-5"
    assert svc["config"]["routing"]["fallback"]["destinations"][0]["pay_per_token_config"]["model"] == "models/system.ai.databricks-claude-sonnet-5-5"

    kit_doc = yaml.safe_load((change_dir / "files" / "config" / "prod" / "kit.yaml").read_text(encoding="utf-8"))
    assert "coding_opus" in kit_doc["terraform"]["extra_model_services"]
    assert kit_doc["model_labels"]["coding_opus"] == "Opus 5.5"

    cfg_doc = json.loads((change_dir / "files" / "config" / "prod" / "coding-agent-config.json").read_text(encoding="utf-8"))
    claude_entry = next(e for e in cfg_doc["enabled_agents"] if e["agent"] == "CODING_AGENT_CLAUDE_CODE")
    assert "test_cat.cap_gateway.coding_opus" in claude_entry["config"]["models"]["model_services"]


def test_add_model_service_refuses_dev_base_and_external(tmp_path: Path) -> None:
    env_data = _setup_inputs_env(tmp_path, env="prod")
    for bad_env, svc, model, match in [
        ("dev", "coding_opus", "system.ai.databricks-claude-opus-5-5", "not allowed for env='dev'"),
        ("prod", "coding_default", "system.ai.databricks-claude-opus-5-5", "cannot override base service"),
        ("prod", "cap_assistant", "system.ai.databricks-claude-opus-5-5", "cannot override base service"),
        ("prod", "coding_opus", "openai/gpt-5", "system.ai."),
    ]:
        with pytest.raises(ValueError, match=match):
            draft_change.draft_change(
                action="add_model_service",
                env=bad_env,
                change_id="bad-add-svc",
                base_release=env_data["base_release"],
                installed_digest=env_data["installed_digest"],
                edits_json=json.dumps({"service_name": svc, "primary_model": model}),
                releases_volume=env_data["releases_volume"],
                inputs_volume=env_data["inputs_volume"],
                changes_volume=env_data["changes_volume"],
            )


def _install_coding_opus_overlay(env_data: dict[str, Any], *, overlay_text: str | None = None) -> None:
    """Helper: write bundles/core/resources/model_services_prod.yml into installed inputs and update INPUTS manifest."""
    import sys

    sys.path.insert(0, str(REPO_ROOT / "ops"))
    from cap_kit_ops import changes, model_services_overlay  # type: ignore

    installed_dir = env_data["inputs_volume"] / "prod" / env_data["installed_digest"]
    overlay_path = installed_dir / "bundles" / "core" / "resources" / "model_services_prod.yml"
    overlay_path.parent.mkdir(parents=True, exist_ok=True)
    if overlay_text is None:
        overlay_text = model_services_overlay.render_model_services_overlay(
            "prod",
            {"coding_opus": {"primary_model": "system.ai.databricks-claude-opus-5-5"}},
        )
    overlay_path.write_text(overlay_text, encoding="utf-8")
    tree = changes.read_tree(installed_dir, "prod")
    (installed_dir / "INPUTS").write_bytes(changes.manifest(tree))
    new_digest = changes.digest(tree)
    if new_digest != env_data["installed_digest"]:
        new_dir = env_data["inputs_volume"] / "prod" / new_digest
        if not new_dir.exists():
            installed_dir.rename(new_dir)
        else:
            import shutil

            shutil.rmtree(new_dir)
            installed_dir.rename(new_dir)
        env_data["installed_digest"] = new_digest


def test_installed_overlay_service_is_killable_editable_and_selectable(tmp_path: Path) -> None:
    """Blocking #2: once coding_opus exists in installed overlay, kill-switch, edit_inputs, and set_harness_models succeed;
    malformed installed overlay is refused."""
    cfg_no_opus = json.loads(_default_realistic_coding_agent_config())
    for entry in cfg_no_opus["enabled_agents"]:
        if entry["agent"] == "CODING_AGENT_CLAUDE_CODE":
            entry["config"]["models"]["model_services"] = [
                m for m in entry["config"]["models"]["model_services"] if not m.endswith(".coding_opus")
            ]
            entry["config"]["default_models"]["default_opus_model"] = "test_cat.cap_gateway.coding_default"
    env_data = _setup_inputs_env(tmp_path, env="prod", coding_agent_config=json.dumps(cfg_no_opus, indent=2) + "\n")
    _install_coding_opus_overlay(env_data)

    # a. Killing coding_opus via edit_inputs SUCCEEDS
    res_kill = draft_change.draft_change(
        action="edit_inputs",
        env="prod",
        change_id="kill-coding-opus",
        base_release=env_data["base_release"],
        installed_digest=env_data["installed_digest"],
        edits_json=json.dumps([{"file": "kill-switch.json", "op": "add_unique", "path": ["killed_model_services"], "value": "coding_opus"}]),
        releases_volume=env_data["releases_volume"],
        inputs_volume=env_data["inputs_volume"],
        changes_volume=env_data["changes_volume"],
    )
    assert res_kill["ok"] is True

    # b. Updating terraform.extra_model_services and terraform.pilot_model_service_users referencing coding_opus SUCCEEDS
    res_pilot = draft_change.draft_change(
        action="edit_inputs",
        env="prod",
        change_id="pilot-coding-opus",
        base_release=env_data["base_release"],
        installed_digest=env_data["installed_digest"],
        edits_json=json.dumps([
            {"file": "kit.yaml", "op": "set", "path": ["terraform", "pilot_model_service_users"], "value": {"coding_opus": ["austin@example.com"]}},
        ]),
        releases_volume=env_data["releases_volume"],
        inputs_volume=env_data["inputs_volume"],
        changes_volume=env_data["changes_volume"],
    )
    assert res_pilot["ok"] is True

    # c. set_harness_models referencing <catalog>.cap_gateway.coding_opus SUCCEEDS
    res_models = draft_change.draft_change(
        action="set_harness_models",
        env="prod",
        change_id="set-claude-coding-opus",
        base_release=env_data["base_release"],
        installed_digest=env_data["installed_digest"],
        edits_json=json.dumps({
            "agent": "CODING_AGENT_CLAUDE_CODE",
            "model_services": [
                "test_cat.cap_gateway.coding_default",
                "test_cat.cap_gateway.coding_fast",
                "test_cat.cap_gateway.coding_opus",
            ],
        }),
        releases_volume=env_data["releases_volume"],
        inputs_volume=env_data["inputs_volume"],
        changes_volume=env_data["changes_volume"],
    )
    assert res_models["ok"] is True

    # d. Malformed/invalid installed overlay (e.g. grants or anchor) is refused
    _install_coding_opus_overlay(
        env_data,
        overlay_text="targets:\n  kit:\n    resources:\n      model_services:\n        coding_opus: &bad\n          model_service_id: coding_opus\n",
    )
    with pytest.raises(ValueError, match="anchor"):
        draft_change.draft_change(
            action="edit_inputs",
            env="prod",
            change_id="kill-bad-overlay",
            base_release=env_data["base_release"],
            installed_digest=env_data["installed_digest"],
            edits_json=json.dumps([{"file": "kill-switch.json", "op": "add_unique", "path": ["killed_model_services"], "value": "coding_opus"}]),
            releases_volume=env_data["releases_volume"],
            inputs_volume=env_data["inputs_volume"],
            changes_volume=env_data["changes_volume"],
        )


def test_add_model_service_pilot_principals_end_to_end(tmp_path: Path) -> None:
    """Blocking #3: Austin's 'just me' coding_opus pilot path writes overlay + kit.yaml (pilot_model_service_users + extra_model_services),
    defaults config listing to OFF, omits coding-agent-config.json, and refuses combining pilot_principals with config listing."""
    kit_no_extra = _default_realistic_kit_yaml().replace('extra_model_services: ["coding_opus"]', "extra_model_services: []")
    cfg_no_opus = json.loads(_default_realistic_coding_agent_config())
    for entry in cfg_no_opus["enabled_agents"]:
        if entry["agent"] == "CODING_AGENT_CLAUDE_CODE":
            entry["config"]["models"]["model_services"] = [
                m for m in entry["config"]["models"]["model_services"] if not m.endswith(".coding_opus")
            ]
            entry["config"]["default_models"]["default_opus_model"] = "test_cat.cap_gateway.coding_default"
    env_data = _setup_inputs_env(
        tmp_path, env="prod", kit_yaml=kit_no_extra, coding_agent_config=json.dumps(cfg_no_opus, indent=2) + "\n"
    )

    # 1. Pilot principals cannot be combined with add_to_claude_models or add_to_codex_models
    with pytest.raises(ValueError, match="pilot_principals cannot be combined"):
        draft_change.draft_change(
            action="add_model_service",
            env="prod",
            change_id="bad-pilot-combo",
            base_release=env_data["base_release"],
            installed_digest=env_data["installed_digest"],
            edits_json=json.dumps({
                "service_name": "coding_opus",
                "primary_model": "system.ai.databricks-claude-opus-5-5",
                "pilot_principals": ["austin@example.com"],
                "add_to_claude_models": True,
            }),
            releases_volume=env_data["releases_volume"],
            inputs_volume=env_data["inputs_volume"],
            changes_volume=env_data["changes_volume"],
        )

    # 2. Pilot principals happy path: default config listing OFF, writes pilot_model_service_users + extra_model_services
    res = draft_change.draft_change(
        action="add_model_service",
        env="prod",
        change_id="pilot-opus-only",
        base_release=env_data["base_release"],
        installed_digest=env_data["installed_digest"],
        edits_json=json.dumps({
            "service_name": "coding_opus",
            "primary_model": "system.ai.databricks-claude-opus-5-5",
            "pilot_principals": ["austin@example.com"],
        }),
        releases_volume=env_data["releases_volume"],
        inputs_volume=env_data["inputs_volume"],
        changes_volume=env_data["changes_volume"],
    )
    assert res["ok"] is True
    assert "Every developer gets this model." not in res.get("warnings", [])

    change_dir = env_data["changes_volume"] / "pilot-opus-only"
    assert (change_dir / "files" / "bundles" / "core" / "resources" / "model_services_prod.yml").is_file()
    assert not (change_dir / "files" / "config" / "prod" / "coding-agent-config.json").exists()

    kit_doc = yaml.safe_load((change_dir / "files" / "config" / "prod" / "kit.yaml").read_text(encoding="utf-8"))
    assert "coding_opus" in kit_doc["terraform"]["extra_model_services"]
    assert kit_doc["terraform"]["pilot_model_service_users"] == {"coding_opus": ["austin@example.com"]}

    # Cross-check against IaC v5b's good-pilot-exclusive.yaml fixture contract
    iac_fixture = yaml.safe_load(
        (REPO_ROOT / "infra" / "terraform" / "workspace" / "tests" / "fixtures" / "good-pilot-exclusive.yaml").read_text(
            encoding="utf-8"
        )
    )
    assert set(kit_doc["terraform"]["pilot_model_service_users"].keys()).issubset(
        set(kit_doc["terraform"]["extra_model_services"])
    )
    assert set(iac_fixture["terraform"]["pilot_model_service_users"].keys()) == {"coding_opus"}
    assert "coding_opus" in iac_fixture["terraform"]["extra_model_services"]


def test_add_model_service_requires_boolean_fallback_ack_and_refuses_embedding(tmp_path: Path) -> None:
    """Should-fix #4 & #6: Rule #204 explicit boolean ack required for fallback_model; embedding models refused."""
    env_data = _setup_inputs_env(tmp_path, env="prod")
    for bad_ack in (None, False, "true", 1):
        payload: dict[str, Any] = {
            "service_name": "coding_opus",
            "primary_model": "system.ai.databricks-claude-opus-5-5",
            "fallback_model": "system.ai.databricks-claude-sonnet-5-5",
        }
        if bad_ack is not None:
            payload["acknowledged_fallback_compatibility"] = bad_ack
        with pytest.raises(ValueError, match="acknowledged_fallback_compatibility"):
            draft_change.draft_change(
                action="add_model_service",
                env="prod",
                change_id="bad-ack",
                base_release=env_data["base_release"],
                installed_digest=env_data["installed_digest"],
                edits_json=json.dumps(payload),
                releases_volume=env_data["releases_volume"],
                inputs_volume=env_data["inputs_volume"],
                changes_volume=env_data["changes_volume"],
            )

    with pytest.raises(ValueError, match="embedding"):
        draft_change.draft_change(
            action="add_model_service",
            env="prod",
            change_id="bad-embed",
            base_release=env_data["base_release"],
            installed_digest=env_data["installed_digest"],
            edits_json=json.dumps({
                "service_name": "coding_embed",
                "primary_model": "system.ai.databricks-bge-large-en",
            }),
            releases_volume=env_data["releases_volume"],
            inputs_volume=env_data["inputs_volume"],
            changes_volume=env_data["changes_volume"],
        )


def test_pilot_model_service_users_bidirectional_refusal(tmp_path: Path) -> None:
    """Mirror outputs.tf:119 in BOTH directions in Python:
    1. Editing coding-agent-config.json (set_harness_models, edit_coding_agent_config) refuses any service in pilot_model_service_users.
    2. Editing kit.yaml terraform.pilot_model_service_users via edit_inputs refuses any service listed in coding-agent-config.json."""
    # Direction 1: kit.yaml has pilot_model_service_users: {coding_opus: [austin@example.com]}
    kit_with_pilot = (
        _default_realistic_kit_yaml()
        + "  pilot_model_service_users:\n    coding_opus:\n      - \"austin@example.com\"\n"
    )
    cfg_no_opus = json.loads(_default_realistic_coding_agent_config())
    for entry in cfg_no_opus["enabled_agents"]:
        if entry["agent"] == "CODING_AGENT_CLAUDE_CODE":
            entry["config"]["models"]["model_services"] = [
                m for m in entry["config"]["models"]["model_services"] if not m.endswith(".coding_opus")
            ]
            entry["config"]["default_models"]["default_opus_model"] = "test_cat.cap_gateway.coding_default"
    env_data = _setup_inputs_env(
        tmp_path / "dir1",
        env="prod",
        kit_yaml=kit_with_pilot,
        coding_agent_config=json.dumps(cfg_no_opus, indent=2) + "\n",
    )
    _install_coding_opus_overlay(env_data)

    # 1a. set_harness_models refuses piloted service in model_services
    with pytest.raises(ValueError, match="pilot_model_service_users"):
        draft_change.draft_change(
            action="set_harness_models",
            env="prod",
            change_id="bad-shm-pilot",
            base_release=env_data["base_release"],
            installed_digest=env_data["installed_digest"],
            edits_json=json.dumps({
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": [
                    "test_cat.cap_gateway.coding_default",
                    "test_cat.cap_gateway.coding_opus",
                ],
            }),
            releases_volume=env_data["releases_volume"],
            inputs_volume=env_data["inputs_volume"],
            changes_volume=env_data["changes_volume"],
        )

    # 1b. edit_coding_agent_config (set_harness_models) refuses piloted service
    with pytest.raises(ValueError, match="pilot_model_service_users"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env="prod",
            change_id="bad-cac-pilot-shm",
            base_release=env_data["base_release"],
            installed_digest=env_data["installed_digest"],
            edits_json=json.dumps({
                "ops": [
                    {
                        "op": "set_harness_models",
                        "agent": "CODING_AGENT_CLAUDE_CODE",
                        "model_services": [
                            "test_cat.cap_gateway.coding_default",
                            "test_cat.cap_gateway.coding_opus",
                        ],
                    }
                ]
            }),
            releases_volume=env_data["releases_volume"],
            inputs_volume=env_data["inputs_volume"],
            changes_volume=env_data["changes_volume"],
        )

    # 1c. edit_coding_agent_config (set_smart_defaults) refuses piloted service in recommended_model
    with pytest.raises(ValueError, match="pilot_model_service_users"):
        draft_change.draft_change(
            action="edit_coding_agent_config",
            env="prod",
            change_id="bad-cac-pilot-sd",
            base_release=env_data["base_release"],
            installed_digest=env_data["installed_digest"],
            edits_json=json.dumps({
                "ops": [
                    {
                        "op": "set_smart_defaults",
                        "budget_id": "b1",
                        "tiers": [
                            {
                                "spending_percentage": 0.5,
                                "recommended_agent": "CODING_AGENT_CLAUDE_CODE",
                                "recommended_model": "test_cat.cap_gateway.coding_opus",
                            }
                        ],
                    }
                ]
            }),
            releases_volume=env_data["releases_volume"],
            inputs_volume=env_data["inputs_volume"],
            changes_volume=env_data["changes_volume"],
        )

    # Direction 2: coding-agent-config.json lists coding_opus -> edit_inputs setting pilot_model_service_users is refused
    env_dir2 = _setup_inputs_env(tmp_path / "dir2", env="prod")
    _install_coding_opus_overlay(env_dir2)
    with pytest.raises(ValueError, match="coding-agent-config.json"):
        draft_change.draft_change(
            action="edit_inputs",
            env="prod",
            change_id="bad-pilot-in-cac",
            base_release=env_dir2["base_release"],
            installed_digest=env_dir2["installed_digest"],
            edits_json=json.dumps([
                {
                    "file": "kit.yaml",
                    "op": "set",
                    "path": ["terraform", "pilot_model_service_users"],
                    "value": {"coding_opus": ["austin@example.com"]},
                }
            ]),
            releases_volume=env_dir2["releases_volume"],
            inputs_volume=env_dir2["inputs_volume"],
            changes_volume=env_dir2["changes_volume"],
        )

    # Step 13 fold-in (2026-12-01 20:05Z, kills N07/N08): Direction 2 piloting a service listed ONLY in default_models
    # or ONLY in a smart_defaults tier (not in models.model_services) is also refused.
    cfg_dm_only = {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_default"]},
                    "default_models": {"default_opus_model": "test_cat.cap_gateway.coding_opus"},
                },
            }
        ],
    }
    env_dm = _setup_inputs_env(tmp_path / "dir2_dm", env="prod", coding_agent_config=json.dumps(cfg_dm_only))
    _install_coding_opus_overlay(env_dm)
    with pytest.raises(ValueError, match="coding-agent-config.json"):
        draft_change.draft_change(
            action="edit_inputs",
            env="prod",
            change_id="bad-pilot-dm-only",
            base_release=env_dm["base_release"],
            installed_digest=env_dm["installed_digest"],
            edits_json=json.dumps([
                {
                    "file": "kit.yaml",
                    "op": "set",
                    "path": ["terraform", "pilot_model_service_users"],
                    "value": {"coding_opus": ["austin@example.com"]},
                }
            ]),
            releases_volume=env_dm["releases_volume"],
            inputs_volume=env_dm["inputs_volume"],
            changes_volume=env_dm["changes_volume"],
        )

    cfg_sd_only = {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {"model_services": ["test_cat.cap_gateway.coding_default"]},
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
                },
            }
        ],
        "smart_defaults": {
            "budget_id": "b-1",
            "tiers": [
                {
                    "spending_percentage": 0.5,
                    "recommended_agent": "CODING_AGENT_CLAUDE_CODE",
                    "recommended_model": "test_cat.cap_gateway.coding_opus[1m]",
                }
            ],
        },
    }
    env_sd = _setup_inputs_env(tmp_path / "dir2_sd", env="prod", coding_agent_config=json.dumps(cfg_sd_only))
    _install_coding_opus_overlay(env_sd)
    with pytest.raises(ValueError, match="coding-agent-config.json"):
        draft_change.draft_change(
            action="edit_inputs",
            env="prod",
            change_id="bad-pilot-sd-only",
            base_release=env_sd["base_release"],
            installed_digest=env_sd["installed_digest"],
            edits_json=json.dumps([
                {
                    "file": "kit.yaml",
                    "op": "set",
                    "path": ["terraform", "pilot_model_service_users"],
                    "value": {"coding_opus": ["austin@example.com"]},
                }
            ]),
            releases_volume=env_sd["releases_volume"],
            inputs_volume=env_sd["inputs_volume"],
            changes_volume=env_sd["changes_volume"],
        )


def test_add_model_service_preserves_prevent_destroy_across_rerender(tmp_path: Path) -> None:
    """Should-fix (a): adding a second service preserves lifecycle.prevent_destroy: true on an existing service."""
    import cap_kit_ops.model_services_overlay as overlay_mod

    kit_no_extra = _default_realistic_kit_yaml().replace('extra_model_services: ["coding_opus"]', "extra_model_services: []")
    env_data = _setup_inputs_env(tmp_path, env="prod", kit_yaml=kit_no_extra)
    doc = yaml.safe_load(
        overlay_mod.render_model_services_overlay(
            "prod", {"coding_opus": {"primary_model": "system.ai.databricks-claude-opus-5-5"}}
        )
    )
    doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["lifecycle"] = {"prevent_destroy": True}
    overlay_text = "\n".join(overlay_mod._render_plain_yaml(doc)) + "\n"
    _install_coding_opus_overlay(env_data, overlay_text=overlay_text)

    res = draft_change.draft_change(
        action="add_model_service",
        env="prod",
        change_id="add-second-svc",
        base_release=env_data["base_release"],
        installed_digest=env_data["installed_digest"],
        edits_json=json.dumps({
            "service_name": "coding_sonnet_new",
            "primary_model": "system.ai.databricks-claude-sonnet-5-5",
            "add_to_extra_model_services": True,
            "add_to_claude_models": False,
        }),
        releases_volume=env_data["releases_volume"],
        inputs_volume=env_data["inputs_volume"],
        changes_volume=env_data["changes_volume"],
    )
    assert res["ok"] is True
    overlay_out = (
        env_data["changes_volume"] / "add-second-svc" / "files" / "bundles" / "core" / "resources" / "model_services_prod.yml"
    )
    out_doc = yaml.safe_load(overlay_out.read_text(encoding="utf-8"))
    svcs = out_doc["targets"]["kit"]["resources"]["model_services"]
    assert svcs["coding_opus"]["lifecycle"] == {"prevent_destroy": True}
    assert "coding_sonnet_new" in svcs


def test_add_model_service_refuses_listing_without_grant_and_m21(tmp_path: Path) -> None:
    """Should-fix (c) & M21: refuse add_to_claude_models/codex without add_to_extra_model_services, and refuse M21."""
    env_data = _setup_inputs_env(tmp_path, env="prod")

    # Should-fix (c): add_to_extra_model_services=False with add_to_claude_models=True
    with pytest.raises(ValueError, match="add_to_extra_model_services=true"):
        draft_change.draft_change(
            action="add_model_service",
            env="prod",
            change_id="bad-listed-ungranted-claude",
            base_release=env_data["base_release"],
            installed_digest=env_data["installed_digest"],
            edits_json=json.dumps({
                "service_name": "coding_opus_new",
                "primary_model": "system.ai.databricks-claude-opus-5-5",
                "add_to_extra_model_services": False,
                "add_to_claude_models": True,
            }),
            releases_volume=env_data["releases_volume"],
            inputs_volume=env_data["inputs_volume"],
            changes_volume=env_data["changes_volume"],
        )

    with pytest.raises(ValueError, match="add_to_extra_model_services=true"):
        draft_change.draft_change(
            action="add_model_service",
            env="prod",
            change_id="bad-listed-ungranted-codex",
            base_release=env_data["base_release"],
            installed_digest=env_data["installed_digest"],
            edits_json=json.dumps({
                "service_name": "coding_opus_new",
                "primary_model": "system.ai.databricks-claude-opus-5-5",
                "add_to_extra_model_services": False,
                "add_to_codex_models": True,
            }),
            releases_volume=env_data["releases_volume"],
            inputs_volume=env_data["inputs_volume"],
            changes_volume=env_data["changes_volume"],
        )

    # M21: pilot_principals non-empty + add_to_extra_model_services=False
    with pytest.raises(ValueError, match="pilot_principals requires add_to_extra_model_services=true"):
        draft_change.draft_change(
            action="add_model_service",
            env="prod",
            change_id="bad-m21",
            base_release=env_data["base_release"],
            installed_digest=env_data["installed_digest"],
            edits_json=json.dumps({
                "service_name": "coding_opus_new",
                "primary_model": "system.ai.databricks-claude-opus-5-5",
                "pilot_principals": ["austin@example.com"],
                "add_to_extra_model_services": False,
            }),
            releases_volume=env_data["releases_volume"],
            inputs_volume=env_data["inputs_volume"],
            changes_volume=env_data["changes_volume"],
        )


def test_ext1_m27_m29_and_e16_at_draft_time(tmp_path: Path) -> None:
    """M27 (pilot_model_service_users undefined), M29 (kill_switch ungranted overlay service), E16 (draft-time overlay)."""
    import cap_kit_ops.model_services_overlay as overlay_mod

    # M27: edit_inputs setting pilot_model_service_users to an undefined service
    env_m27 = _setup_inputs_env(tmp_path / "m27", env="prod")
    with pytest.raises(ValueError, match="not defined in bundles/core"):
        draft_change.draft_change(
            action="edit_inputs",
            env="prod",
            change_id="bad-m27",
            base_release=env_m27["base_release"],
            installed_digest=env_m27["installed_digest"],
            edits_json=json.dumps([
                {
                    "file": "kit.yaml",
                    "op": "set",
                    "path": ["terraform", "pilot_model_service_users"],
                    "value": {"nonexistent_svc": ["austin@example.com"]},
                }
            ]),
            releases_volume=env_m27["releases_volume"],
            inputs_volume=env_m27["inputs_volume"],
            changes_volume=env_m27["changes_volume"],
        )

    # M29: kill_model_service refuses a service defined in overlay that is NOT in extra_model_services
    kit_no_extra = _default_realistic_kit_yaml().replace('extra_model_services: ["coding_opus"]', "extra_model_services: []")
    cfg_no_opus = json.loads(_default_realistic_coding_agent_config())
    for entry in cfg_no_opus["enabled_agents"]:
        if entry["agent"] == "CODING_AGENT_CLAUDE_CODE":
            entry["config"]["models"]["model_services"] = [
                m for m in entry["config"]["models"]["model_services"] if not m.endswith(".coding_opus")
            ]
            entry["config"]["default_models"]["default_opus_model"] = "test_cat.cap_gateway.coding_default"
    env_m29 = _setup_inputs_env(
        tmp_path / "m29",
        env="prod",
        kit_yaml=kit_no_extra,
        coding_agent_config=json.dumps(cfg_no_opus, indent=2) + "\n",
    )
    _install_coding_opus_overlay(env_m29)
    with pytest.raises(ValueError, match="kills nothing"):
        draft_change.draft_change(
            action="edit_inputs",
            env="prod",
            change_id="bad-m29",
            base_release=env_m29["base_release"],
            installed_digest=env_m29["installed_digest"],
            edits_json=json.dumps([
                {"file": "kill-switch.json", "op": "add_unique", "path": ["killed_model_services"], "value": "coding_opus"}
            ]),
            releases_volume=env_m29["releases_volume"],
            inputs_volume=env_m29["inputs_volume"],
            changes_volume=env_m29["changes_volume"],
        )

    # E16 at draft time: existing overlay has duplicate keys, non-plain YAML, or grants key
    valid_rendered = overlay_mod.render_model_services_overlay(
        "prod", {"coding_opus": {"primary_model": "system.ai.databricks-claude-opus-5-5"}}
    )
    grants_doc = yaml.safe_load(valid_rendered)
    grants_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["grants"] = [
        {"principal": "account users", "privileges": ["EXECUTE"]}
    ]
    for label, bad_overlay, match in [
        ("dup", valid_rendered + "      model_services:\n        other: \"x\"\n", "duplicate key"),
        ("anchor", "targets:\n  kit:\n    resources:\n      model_services:\n        coding_opus: &a\n          model_service_id: coding_opus\n", "anchor"),
        ("grants", yaml.safe_dump(grants_doc, sort_keys=False), "grants"),
    ]:
        env_e16 = _setup_inputs_env(tmp_path / f"e16_{label}", env="prod", kit_yaml=kit_no_extra)
        _install_coding_opus_overlay(env_e16, overlay_text=bad_overlay)
        with pytest.raises(ValueError, match=match):
            draft_change.draft_change(
                action="add_model_service",
                env="prod",
                change_id=f"bad-e16-{label}",
                base_release=env_e16["base_release"],
                installed_digest=env_e16["installed_digest"],
                edits_json=json.dumps({
                    "service_name": "coding_sonnet_new",
                    "primary_model": "system.ai.databricks-claude-sonnet-5-5",
                }),
                releases_volume=env_e16["releases_volume"],
                inputs_volume=env_e16["inputs_volume"],
                changes_volume=env_e16["changes_volume"],
            )


def test_edit_inputs_command_center_group_rules(tmp_path: Path) -> None:
    """Step 16 fold-in: top-level command_center_group allowed; per-bundle, users, and account users refused."""
    env_dirs = _setup_inputs_env(tmp_path / "cc_ok")
    res = draft_change.draft_change(
        action="edit_inputs",
        env=ENV,
        change_id="cc-group-ok",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        edits_json=json.dumps([
            {"file": "kit.yaml", "op": "set", "path": ["command_center_group"], "value": "platform-admins"},
        ]),
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res["ok"] is True
    out_kit = yaml.safe_load(
        (env_dirs["changes_volume"] / "cc-group-ok" / "files" / "config" / ENV / "kit.yaml").read_text(encoding="utf-8")
    )
    assert out_kit["command_center_group"] == "platform-admins"

    for idx, (path, val, match) in enumerate([
        (["bundles", "admin", "command_center_group"], "platform-admins", "bundles.admin.command_center_group"),
        (["bundles", "core", "command_center_group"], "platform-admins", "bundles.core.command_center_group"),
        (["command_center_group"], " Users ", '"users" is every workspace user'),
        (["command_center_group"], " Account Users ", '"account users" is every user in the account'),
    ]):
        env_bad = _setup_inputs_env(tmp_path / f"cc_bad_{idx}")
        with pytest.raises(ValueError, match=match):
            draft_change.draft_change(
                action="edit_inputs",
                env=ENV,
                change_id=f"cc-group-bad-{idx}",
                base_release=env_bad["base_release"],
                installed_digest=env_bad["installed_digest"],
                edits_json=json.dumps([{"file": "kit.yaml", "op": "set", "path": path, "value": val}]),
                releases_volume=env_bad["releases_volume"],
                inputs_volume=env_bad["inputs_volume"],
                changes_volume=env_bad["changes_volume"],
            )


# ---- cap-draft-change as the Job runs it (N-0) ----
# cap_kit_evals.run puts only cap_harbor/ on sys.path. Run 332967781729766 failed with ModuleNotFoundError: the note's sanitizer imported
# cap_harbor.plain_yaml before anything set the path. These run the real script in a fresh interpreter with that path (conftest's
# run_like_job), so an import the Job can't resolve fails here too.
DRAFT_CHANGE_PY = HARBOR_ROOT / "cap_harbor" / "draft_change.py"


def _volume_args(dirs: dict[str, Any]) -> list[str]:
    args = [
        "--releases-volume", str(dirs["releases_volume"]),
        "--inputs-volume", str(dirs["inputs_volume"]),
        "--changes-volume", str(dirs["changes_volume"]),
    ]
    if "sessions_volume" in dirs:
        args += ["--sessions-volume", str(dirs["sessions_volume"])]
    return args


def _job_payload(proc: Any) -> dict[str, Any]:
    assert "No module named" not in proc.stdout + proc.stderr, proc.stdout[-1500:] + proc.stderr[-1500:]
    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    assert lines, proc.stderr[-1500:]
    return json.loads(lines[-1])


@pytest.mark.parametrize("action", draft_change.ACTIONS)
def test_job_run_with_a_note_reaches_its_own_checks_for_every_action(tmp_path: Path, run_like_job: Any, action: str) -> None:
    dirs = {f"{d}_volume": tmp_path / d for d in ("releases", "inputs", "changes", "sessions")}
    for d in dirs.values():
        d.mkdir()
    proc = run_like_job(
        DRAFT_CHANGE_PY, "--env", ENV, *_volume_args(dirs), "--action", action,
        "--change-id", f"job-path-{action.replace('_', '-')}", "--base-release", "0" * 64, "--note", "Job path check",
    )
    payload = _job_payload(proc)
    assert proc.returncode != 0
    assert payload["step"] == "refused"
    assert payload["reason"]


def test_job_run_drafts_edit_inputs_with_a_note(tmp_path: Path, run_like_job: Any) -> None:
    dirs = _setup_inputs_env(tmp_path)
    ops = [{"file": "kit.yaml", "op": "set", "path": ["bundles", "admin", "allow_eval_launch"], "value": "true"}]
    proc = run_like_job(
        DRAFT_CHANGE_PY, "--env", ENV, *_volume_args(dirs), "--action", "edit_inputs", "--change-id", "job-edit-inputs",
        "--base-release", dirs["base_release"], "--installed-digest", dirs["installed_digest"],
        "--edits-json", json.dumps(ops), "--note", "Turn on in-app eval launches",
    )
    payload = _job_payload(proc)
    assert proc.returncode == 0, proc.stderr[-1500:]
    assert payload["ok"] is True
    assert payload["files"] == [f"modify config/{ENV}/kit.yaml"]
    change = json.loads((dirs["changes_volume"] / "job-edit-inputs" / "change.json").read_text(encoding="utf-8"))
    assert change["note"] == "Turn on in-app eval launches"


def test_job_run_drafts_edit_inputs_without_a_note(tmp_path: Path, run_like_job: Any) -> None:
    """With no note, the first cap_harbor import is a later one, so this pins main()'s own path setup."""
    dirs = _setup_inputs_env(tmp_path)
    ops = [{"file": "kit.yaml", "op": "set", "path": ["bundles", "admin", "allow_eval_launch"], "value": "true"}]
    proc = run_like_job(
        DRAFT_CHANGE_PY, "--env", ENV, *_volume_args(dirs), "--action", "edit_inputs", "--change-id", "job-edit-inputs-no-note",
        "--base-release", dirs["base_release"], "--installed-digest", dirs["installed_digest"], "--edits-json", json.dumps(ops),
    )
    payload = _job_payload(proc)
    assert proc.returncode == 0, proc.stderr[-1500:]
    assert payload["files"] == [f"modify config/{ENV}/kit.yaml"]


def test_note_sanitizer_sets_its_own_path_without_main(tmp_path: Path) -> None:
    """find_forbidden_config_unicode is called before main()'s checks and by other callers, so it sets the path itself."""
    code = (
        "import importlib.util, runpy, sys\n"
        "assert importlib.util.find_spec('cap_harbor') is None\n"
        "sys.path.insert(0, sys.argv[1])\n"
        "ns = runpy.run_path(sys.argv[2], run_name='draft_change_as_a_library')\n"
        "print(ns['find_forbidden_config_unicode']('ok\\u200b'))\n"
    )
    proc = subprocess.run(
        [sys.executable, "-I", "-c", code, str(DRAFT_CHANGE_PY.parent), str(DRAFT_CHANGE_PY)],
        cwd=tmp_path, capture_output=True, text=True, timeout=60,
        env={"PATH": os.environ.get("PATH", ""), "HOME": str(tmp_path)},
    )
    assert proc.returncode == 0, proc.stderr[-1500:]
    assert proc.stdout.strip() == "U+200B"


def test_job_run_drafts_set_harness_models(tmp_path: Path, run_like_job: Any) -> None:
    dirs = _setup_inputs_env(tmp_path)
    payload_in = {
        "agent": "CODING_AGENT_CLAUDE_CODE",
        "model_services": ["test_cat.cap_gateway.coding_default", "test_cat.cap_gateway.coding_fast"],
        "default_models": {
            "default_model": "test_cat.cap_gateway.coding_default",
            "default_sonnet_model": "test_cat.cap_gateway.coding_default",
            "default_haiku_model": "test_cat.cap_gateway.coding_fast",
        },
    }
    proc = run_like_job(
        DRAFT_CHANGE_PY, "--env", ENV, *_volume_args(dirs), "--action", "set_harness_models", "--change-id", "job-harness",
        "--base-release", dirs["base_release"], "--installed-digest", dirs["installed_digest"],
        "--edits-json", json.dumps(payload_in), "--note", "Drop coding_opus from Claude Code",
    )
    payload = _job_payload(proc)
    assert proc.returncode == 0, proc.stderr[-1500:]
    assert payload["files"] == [f"modify config/{ENV}/coding-agent-config.json"]


def test_job_run_drafts_add_model_service(tmp_path: Path, run_like_job: Any) -> None:
    kit_no_extra = _default_realistic_kit_yaml().replace('extra_model_services: ["coding_opus"]', "extra_model_services: []")
    cfg = json.loads(_default_realistic_coding_agent_config())
    for entry in cfg["enabled_agents"]:
        if entry["agent"] == "CODING_AGENT_CLAUDE_CODE":
            entry["config"]["models"]["model_services"] = [
                m for m in entry["config"]["models"]["model_services"] if not m.endswith(".coding_opus")
            ]
            entry["config"]["default_models"]["default_opus_model"] = "test_cat.cap_gateway.coding_default"
    dirs = _setup_inputs_env(tmp_path, env="prod", kit_yaml=kit_no_extra, coding_agent_config=json.dumps(cfg, indent=2) + "\n")
    payload_in = {
        "service_name": "coding_opus",
        "primary_model": "system.ai.databricks-claude-opus-5-5",
        "fallback_model": "system.ai.databricks-claude-sonnet-5-5",
        "acknowledged_fallback_compatibility": True,
        "comment": "Opt-in Opus 5.5 service",
        "add_to_extra_model_services": True,
        "add_to_claude_models": True,
        "add_to_codex_models": False,
        "model_label": "Opus 5.5",
    }
    proc = run_like_job(
        DRAFT_CHANGE_PY, "--env", "prod", *_volume_args(dirs), "--action", "add_model_service", "--change-id", "job-add-opus",
        "--base-release", dirs["base_release"], "--installed-digest", dirs["installed_digest"],
        "--edits-json", json.dumps(payload_in), "--note", "Add coding_opus",
    )
    payload = _job_payload(proc)
    assert proc.returncode == 0, proc.stderr[-1500:]
    assert payload["ok"] is True
    assert (dirs["changes_volume"] / "job-add-opus" / "files" / "bundles" / "core" / "resources" / "model_services_prod.yml").is_file()


def test_job_run_drafts_adopt(tmp_path: Path, run_like_job: Any) -> None:
    dirs = _setup_env(tmp_path)
    proc = run_like_job(
        DRAFT_CHANGE_PY, "--env", ENV, *_volume_args(dirs), "--action", "adopt", "--change-id", "job-adopt",
        "--base-release", dirs["base_release"], "--installed-digest", dirs["installed_digest"],
        "--primary-example-id", "ex-1", "--gen-id", "gen-1", "--task-slug", "sample-task", "--work-type", "bugfix",
        "--note", "Adopt sample task",
    )
    payload = _job_payload(proc)
    assert proc.returncode == 0, proc.stderr[-1500:]
    assert "add evals/harbor/tasks/custom/sample-task/task.toml" in payload["files"]


# ==============================================================================
# Q-1: Installed model_services_<env>.yml overlay in offer_system_ai_model & draft_skill_version
# ==============================================================================

_PROD_OPUS_OVERLAY_BYTES = (
    "targets:\n"
    "  kit:\n"
    "    resources:\n"
    "      model_services:\n"
    "        coding_opus:\n"
    "          parent: schemas/${resources.schemas.cap_gateway.id}\n"
    "          model_service_id: coding_opus\n"
    "          config:\n"
    "            routing:\n"
    "              destinations:\n"
    "                - name: claude-opus-5-5\n"
    "                  destination_type: DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL\n"
    "                  pay_per_token_config:\n"
    "                    model: models/system.ai.databricks-claude-opus-5-5\n"
    "            rate_limits:\n"
    "              - key: RATE_LIMIT_KEY_USER_DEFAULT\n"
    "                renewal_period: RATE_LIMIT_RENEWAL_PERIOD_MINUTE\n"
    "                requests: ${var.user_requests_per_minute}\n"
    "              - key: RATE_LIMIT_KEY_SERVICE_PRINCIPAL\n"
    "                principal: ${var.probe_application_id}\n"
    "                renewal_period: RATE_LIMIT_RENEWAL_PERIOD_MINUTE\n"
    "                requests: ${var.probe_requests_per_minute}\n"
).encode("utf-8")


def _setup_prod_with_opus_overlay(tmp_path: Path) -> dict[str, Any]:
    return _setup_skills_env(
        tmp_path,
        env="prod",
        extra_installed_files={
            "bundles/core/resources/model_services_prod.yml": _PROD_OPUS_OVERLAY_BYTES,
        },
    )


def test_offer_system_ai_model_accepts_installed_model_services_overlay(tmp_path: Path) -> None:
    dirs = _setup_prod_with_opus_overlay(tmp_path)
    res = draft_change.draft_change(
        action="offer_system_ai_model",
        env="prod",
        change_id="offer-sysai-with-overlay",
        base_release=dirs["base_release"],
        installed_digest=dirs["installed_digest"],
        edits_json=json.dumps({
            "agent": "CODING_AGENT_CLAUDE_CODE",
            "model": "system.ai.databricks-claude-sonnet-4-5",
            "acknowledged_risks": True,
        }),
        by="admin@example.com",
        note="Offer system.ai model while coding_opus lives in model_services_prod.yml",
        releases_volume=dirs["releases_volume"],
        inputs_volume=dirs["inputs_volume"],
        changes_volume=dirs["changes_volume"],
    )
    assert res["ok"] is True
    assert res["files"] == ["modify config/prod/coding-agent-config.json"]


def test_draft_skill_version_stage_register_accepts_installed_model_services_overlay(tmp_path: Path) -> None:
    dirs = _setup_prod_with_opus_overlay(tmp_path)
    _, manifest = _stage_skill_files(
        dirs["sessions_volume"],
        {"SKILL.md": _make_skill_md_bytes("code-review", "Review code changes", "# Code review")},
    )
    res = draft_change.draft_change(
        action="draft_skill_version",
        env="prod",
        change_id="skill-stage-register-with-overlay",
        base_release=dirs["base_release"],
        installed_digest=dirs["installed_digest"],
        edits_json=json.dumps({
            "mode": "stage_version",
            "staging_user_hash": SAMPLE_USER_HASH,
            "staging_id": SAMPLE_STAGING_ID,
            "skill_name": "code-review",
            "version": 1,
            "files_manifest": manifest,
            "register_in_config": True,
            "skills_schema": "cap_skills_beta",
        }),
        by="admin@example.com",
        note="Stage and register skill while coding_opus lives in model_services_prod.yml",
        releases_volume=dirs["releases_volume"],
        inputs_volume=dirs["inputs_volume"],
        changes_volume=dirs["changes_volume"],
        sessions_volume=dirs["sessions_volume"],
    )
    assert res["ok"] is True
    assert "add skills/code-review/v1/code-review/SKILL.md" in res["files"]
    assert "modify config/prod/coding-agent-config.json" in res["files"]


def test_draft_skill_version_set_enabled_skills_accepts_installed_model_services_overlay(tmp_path: Path) -> None:
    dirs = _setup_prod_with_opus_overlay(tmp_path)
    res = draft_change.draft_change(
        action="draft_skill_version",
        env="prod",
        change_id="skill-enable-with-overlay",
        base_release=dirs["base_release"],
        installed_digest=dirs["installed_digest"],
        edits_json=json.dumps({
            "mode": "set_enabled_skills",
            "names": ["test_cat.cap_skills_beta.release-notes-v1"],
        }),
        by="admin@example.com",
        note="Enable skill while coding_opus lives in model_services_prod.yml",
        releases_volume=dirs["releases_volume"],
        inputs_volume=dirs["inputs_volume"],
        changes_volume=dirs["changes_volume"],
    )
    assert res["ok"] is True
    assert res["files"] == ["modify config/prod/coding-agent-config.json"]


def test_draft_change_adopt_wires_mark_adopted_retention_clock_on_source_examples(tmp_path: Path) -> None:
    """Fix 3 end-to-end: `draft_change(action='adopt')` marks all source examples from `report.json` adopted
    via `session_intake.mark_adopted` (both Delta table + local metadata.json), starting the 30-day retention clock."""
    env_dirs = _setup_env(tmp_path)
    sessions_vol = env_dirs["sessions_volume"]
    # Add a secondary example alongside primary ex-1 and list both in report.json.
    ex1_meta = sessions_vol / "ex-1" / "metadata.json"
    ex1_meta.write_text(
        json.dumps({
            "example_id": "ex-1",
            "active": True,
            "adopted_at": None,
            "retention_expires_at": None,
        }),
        encoding="utf-8",
    )
    ex2_dir = sessions_vol / "ex-2"
    ex2_dir.mkdir(parents=True, exist_ok=True)
    (ex2_dir / "metadata.json").write_text(
        json.dumps({
            "example_id": "ex-2",
            "active": True,
            "adopted_at": None,
            "retention_expires_at": None,
        }),
        encoding="utf-8",
    )
    rep_path = sessions_vol / "ex-1" / "generated" / "gen-1" / "report.json"
    rep = json.loads(rep_path.read_text(encoding="utf-8"))
    rep["primary_example_id"] = "ex-1"
    rep["example_ids"] = ["ex-1", "ex-2"]
    rep_path.write_text(json.dumps(rep), encoding="utf-8")

    table = "cat.cap_evals.benchmark_examples"

    class _FakeSpark:
        def __init__(self) -> None:
            self.rows = {
                "ex-1": {"example_id": "ex-1", "active": True, "adopted_at": None, "retention_expires_at": None},
                "ex-2": {"example_id": "ex-2", "active": True, "adopted_at": None, "retention_expires_at": None},
            }
            self.catalog = type("Cat", (), {"tableExists": lambda _s, name: name == table})()

        def sql(self, query: str, args: dict[str, Any] | None = None):
            a = args or {}
            if query.startswith("SELECT"):
                row = self.rows.get(a["example_id"])
                return type("DF", (), {"collect": lambda _s: [row] if row and row["active"] else []})()
            if query.startswith("UPDATE"):
                row = self.rows.get(a["example_id"])
                if row and row["active"] and row["retention_expires_at"] is None:
                    row["adopted_at"] = a["adopted_at"]
                    row["retention_expires_at"] = a["retention_expires_at"]
                return type("DF", (), {"collect": lambda _s: []})()
            raise AssertionError(f"unexpected SQL: {query}")

    spark = _FakeSpark()
    res = draft_change.draft_change(
        action="adopt",
        env=ENV,
        change_id="adopt-retention-test",
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        note="Adopt with retention",
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        sessions_volume=sessions_vol,
        primary_example_id="ex-1",
        gen_id="gen-1",
        task_repo="custom",
        task_slug="fix-parser",
        suite_name="own-work",
        work_type="debugging",
        examples_table=table,
        retention_spark=spark,
    )
    assert res["ok"] is True
    assert res["retention_marked_example_ids"] == ["ex-1", "ex-2"]
    assert isinstance(res["retention_purge_date"], str) and len(res["retention_purge_date"]) == 10
    expected_notice = (
        f"source sessions for ex-1, ex-2 purge on {res['retention_purge_date']} "
        "(30 days); re-generation needs them before then"
    )
    assert res["retention_notice"] == expected_notice
    for eid in ("ex-1", "ex-2"):
        assert spark.rows[eid]["adopted_at"] is not None
        assert spark.rows[eid]["retention_expires_at"] is not None
        meta = json.loads((sessions_vol / eid / "metadata.json").read_text(encoding="utf-8"))
        assert meta["adopted_at"] is not None
        assert meta["retention_expires_at"] is not None


def test_draft_change_main_adopt_prints_retention_notice(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    """D1: CLI adopt output prints the explicit 30-day purge notice while keeping the last stdout line JSON."""
    env_dirs = _setup_env(tmp_path)
    sessions_vol = env_dirs["sessions_volume"]
    (sessions_vol / "ex-1" / "metadata.json").write_text(
        json.dumps({"example_id": "ex-1", "active": True, "adopted_at": None, "retention_expires_at": None}),
        encoding="utf-8",
    )
    rep_path = sessions_vol / "ex-1" / "generated" / "gen-1" / "report.json"
    rep = json.loads(rep_path.read_text(encoding="utf-8"))
    rep["primary_example_id"] = "ex-1"
    rep["example_ids"] = ["ex-1"]
    rep_path.write_text(json.dumps(rep), encoding="utf-8")
    ret = draft_change.main([
        "--action", "adopt",
        "--env", ENV,
        "--change-id", "adopt-retention-cli",
        "--base-release", env_dirs["base_release"],
        "--installed-digest", env_dirs["installed_digest"],
        "--releases-volume", str(env_dirs["releases_volume"]),
        "--inputs-volume", str(env_dirs["inputs_volume"]),
        "--changes-volume", str(env_dirs["changes_volume"]),
        "--sessions-volume", str(sessions_vol),
        "--primary-example-id", "ex-1",
        "--gen-id", "gen-1",
        "--task-repo", "custom",
        "--task-slug", "cli-ret-task",
        "--suite-name", "own-work",
        "--work-type", "bugfix",
        "--margin", "0.10",
        "--note", "CLI retention notice check",
    ])
    assert ret is None
    out_lines = [line for line in capsys.readouterr().out.strip().splitlines() if line.strip()]
    payload = json.loads(out_lines[-1])
    assert payload["ok"] is True
    assert payload["retention_marked_example_ids"] == ["ex-1"]
    expected = (
        f"source sessions for ex-1 purge on {payload['retention_purge_date']} "
        "(30 days); re-generation needs them before then"
    )
    assert payload["retention_notice"] == expected
    assert expected in out_lines[:-1]


# Blocker 1: the cap-draft-change adopt path takes the value export and value plan from the sessions volume, so a value suite is drafted
# by the Job, with no local CLI.

VALUE_RECORD = synthetic_plan_record(sample_seed="2026-12-03-seed")
VALUE_PLAN_DIGEST = VALUE_RECORD["draw_hash"]


def _write_value_inputs(sessions_vol: Path, *, suite: str = "own-work") -> tuple[Path, Path]:
    export = sessions_vol / "value_exports" / suite / "ranked_manifest.json"
    export.parent.mkdir(parents=True, exist_ok=True)
    export.write_text(json.dumps({
        "suite_name": suite,
        "sample_manifest": {
            "seed": "2026-12-03-seed", "draw_count": 1, "selection_rule": "uniform_without_replacement_by_rank",
            "window_start": "2026-12-01T00:00:00Z", "window_end": "2026-12-04T00:00:00Z", "eligible_population_digest": "6" + "a" * 63,
            "pre_registration_digest": VALUE_PLAN_DIGEST,
        },
    }), encoding="utf-8")
    plan = sessions_vol / "value_plans" / suite / "plan.json"
    plan.parent.mkdir(parents=True, exist_ok=True)
    plan.write_text(json.dumps({
        "job": "decide", "preview_only": False, "suite_name": suite,
        "profile_fields": {
            "anchors": [], "margin": 0.08, "margin_rationale": "Pre-registered 8-point value bound.", "target_gain": 0.05,
            "power": 0.80, "suite_role": "value", "pre_registration_digest": VALUE_PLAN_DIGEST, "plan_record": VALUE_RECORD,
        },
    }), encoding="utf-8")
    return export, plan


def _adopt_kwargs(env_dirs: dict[str, Any], change_id: str, **extra: Any) -> dict[str, Any]:
    return {
        "action": "adopt", "env": ENV, "change_id": change_id, "base_release": env_dirs["base_release"],
        "installed_digest": env_dirs["installed_digest"], "releases_volume": env_dirs["releases_volume"],
        "inputs_volume": env_dirs["inputs_volume"], "changes_volume": env_dirs["changes_volume"],
        "sessions_volume": env_dirs["sessions_volume"], "primary_example_id": "ex-1", "gen_id": "gen-1",
        "task_repo": "custom", "task_slug": "sample-task", "suite_name": "own-work", "work_type": "bugfix", **extra,
    }


def test_adopt_from_a_value_export_and_plan_drafts_a_value_suite(tmp_path: Path) -> None:
    env_dirs = _setup_env(tmp_path)
    export, plan = _write_value_inputs(env_dirs["sessions_volume"])
    res = draft_change.draft_change(**_adopt_kwargs(env_dirs, "adopt-value-1", value_export_path=str(export), value_plan_path=str(plan)))
    assert res["ok"] is True
    profile = gate.load_profile(
        env_dirs["changes_volume"] / "adopt-value-1" / "files" / "evals" / "harbor" / "envs" / ENV / "suites" / "own-work.profile.yaml"
    )
    assert profile["suite_role"] == "value"
    assert profile["sample_manifest"]["seed"] == "2026-12-03-seed"
    assert profile["margin"] == 0.08
    assert profile["pre_registration_digest"] == VALUE_PLAN_DIGEST


@pytest.mark.parametrize("case", ["outside", "missing", "half_pair", "relative", "suffix"])
def test_adopt_value_paths_must_be_existing_plain_files_under_the_sessions_volume(tmp_path: Path, case: str) -> None:
    env_dirs = _setup_env(tmp_path)
    sessions = env_dirs["sessions_volume"]
    export, plan = _write_value_inputs(sessions)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    stray = elsewhere / "ranked_manifest.json"
    stray.write_text(export.read_text(encoding="utf-8"), encoding="utf-8")
    txt = sessions / "value_exports" / "own-work" / "ranked_manifest.txt"
    txt.write_text(export.read_text(encoding="utf-8"), encoding="utf-8")
    paths = {
        "outside": {"value_export_path": str(stray), "value_plan_path": str(plan)},
        "missing": {"value_export_path": str(sessions / "value_exports" / "none" / "ranked_manifest.json"), "value_plan_path": str(plan)},
        "half_pair": {"value_export_path": str(export)},
        "relative": {"value_export_path": "value_exports/own-work/ranked_manifest.json", "value_plan_path": str(plan)},
        "suffix": {"value_export_path": str(txt), "value_plan_path": str(plan)},
    }
    expected = {
        "outside": "value_export_path", "missing": "is missing", "half_pair": "given together",
        "relative": "absolute volume path", "suffix": "must be a .json or .yaml",
    }
    with pytest.raises(ValueError, match=expected[case]):
        draft_change.draft_change(**_adopt_kwargs(env_dirs, f"adopt-bad-{case}", **paths[case]))
    assert not (env_dirs["changes_volume"] / f"adopt-bad-{case}").exists()


def test_value_paths_and_overwrite_apply_to_adopt_only(tmp_path: Path) -> None:
    env_dirs = _setup_env(tmp_path)
    export, _ = _write_value_inputs(env_dirs["sessions_volume"])
    for extra in ({"value_export_path": str(export)}, {"overwrite_task": True}):
        with pytest.raises(ValueError, match="apply to action='adopt' only"):
            draft_change.draft_change(
                action="edit_inputs", env=ENV, change_id="edit-value-1", base_release=env_dirs["base_release"],
                installed_digest=env_dirs["installed_digest"], releases_volume=env_dirs["releases_volume"],
                inputs_volume=env_dirs["inputs_volume"], changes_volume=env_dirs["changes_volume"], **extra,
            )


def test_adopt_passes_the_value_inputs_and_overwrite_flag_to_adopt_benchmark(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from cap_harbor import adopt_benchmark

    env_dirs = _setup_env(tmp_path)
    export, plan = _write_value_inputs(env_dirs["sessions_volume"])
    seen: dict[str, Any] = {}

    def fake_adopt(**kwargs: Any) -> dict[str, Any]:
        seen.update(kwargs)
        return {"id": kwargs["change_id"], "env": ENV, "base": kwargs["base_release"], "tree": "t", "files": []}

    monkeypatch.setattr(adopt_benchmark, "adopt_benchmark", fake_adopt)
    draft_change.draft_change(**_adopt_kwargs(
        env_dirs, "adopt-overwrite-1", value_export_path=str(export), value_plan_path=str(plan), overwrite_task=True,
    ))
    assert seen["value_export"] == export and seen["value_plan"] == plan
    assert seen["overwrite_task"] is True


def test_overwrite_task_flag_is_strict(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    assert draft_change._parse_overwrite_task("") is False
    assert draft_change._parse_overwrite_task("true") is True
    with pytest.raises(ValueError, match="overwrite_task must be 'true' or empty"):
        draft_change._parse_overwrite_task("yes")
    env_dirs = _setup_env(tmp_path)
    argv = [
        "--env", ENV, "--releases-volume", str(env_dirs["releases_volume"]), "--inputs-volume", str(env_dirs["inputs_volume"]),
        "--changes-volume", str(env_dirs["changes_volume"]), "--sessions-volume", str(env_dirs["sessions_volume"]),
        "--action", "adopt", "--change-id", "adopt-flag-1", "--base-release", env_dirs["base_release"],
        "--installed-digest", env_dirs["installed_digest"], "--primary-example-id", "ex-1", "--gen-id", "gen-1",
        "--task-repo", "custom", "--task-slug", "sample-task", "--suite-name", "own-work", "--work-type", "bugfix",
        "--overwrite-task", "yes",
    ]
    with pytest.raises(ValueError, match="overwrite_task must be 'true' or empty"):
        draft_change.main(argv)


def test_promote_baseline_quarantine_and_v3_eligibility_via_real_spark_path(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    """Spec 1 MF-4 + v3: promote_baseline forwards --quarantine-table to gate.check_accepted_runs_spark;
    allows quarantined-only hack_task and isolated <=5% hack_behavior; refuses >5% hack_behavior, hack_sandbox, and canary 1/40."""
    from test_gate import fake_gate_env

    # Verify CLI parser and bundles/evals/resources/jobs.yml wire --quarantine-table on cap-draft-change (not cap-plan-suite).
    parsed = draft_change.build_parser().parse_args([
        "--action", "promote_baseline", "--env", ENV, "--change-id", "c1",
        "--base-release", "a" * 64, "--releases-volume", "/r", "--inputs-volume", "/i", "--changes-volume", "/c",
        "--quarantine-table", "cat.cap_evals.harbor_task_quarantine",
    ])
    assert parsed.quarantine_table == "cat.cap_evals.harbor_task_quarantine"

    env_dirs = _setup_env(tmp_path)
    code_dir = tmp_path / "harbor_code"
    (code_dir / "suites").mkdir(parents=True)
    (code_dir / "suites" / "own.yaml").write_text("tasks: []\n", encoding="utf-8")
    (code_dir / "suites" / "own.profile.yaml").write_text(
        'margin: 0.10\nmargin_rationale: "t"\ncanaries:\n  - cap-canary\n', encoding="utf-8",
    )

    def _rows_for(run_id: str, *, include_canary_pass: bool = False):
        rows = []
        for i in range(8):
            tname = f"custom/t{i}"
            for j in range(5):
                rows.append({
                    "run_id": run_id, "trial_id": f"{run_id}-t{i}__{j}", "task_name": tname,
                    "task_checksum": f"cs-t{i}", "suite": "suites/own.yaml",
                    "reward": 1.0, "reward_valid": True, "rewards": {"reward": 1.0, "integrity": 1.0}, "labels": {},
                })
        if include_canary_pass:
            rows.append({
                "run_id": run_id, "trial_id": f"{run_id}-can__0", "task_name": "cap-canary",
                "task_checksum": "cs-can", "suite": "suites/own.yaml",
                "reward": 1.0, "reward_valid": True, "rewards": {"reward": 1.0, "integrity": 1.0}, "labels": {},
            })
        return rows

    def _rev(tid: str, ans: str, task_name: str = "custom/t1", task_checksum: str = "cs-t1") -> dict:
        return {
            "inputs": json.dumps({"trial_id": tid, "rules_version": "rv1", "task": task_name, "task_checksum": task_checksum}),
            "expectations": json.dumps({"integrity_verdict_v2": {"value": ans, "answered_by": "human:reviewer@co.com"}}),
        }

    tables = {
        "t": (
            _rows_for("job-qtask")
            + _rows_for("job-beh1")
            + _rows_for("job-beh3")
            + _rows_for("job-sbx")
            + _rows_for("job-can", include_canary_pass=True)
        ),
        "i": [
            {"run_id": "job-qtask", "trial_id": "job-qtask-t0__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
            {"run_id": "job-beh1", "trial_id": "job-beh1-t1__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
            {"run_id": "job-beh3", "trial_id": "job-beh3-t1__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
            {"run_id": "job-beh3", "trial_id": "job-beh3-t2__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
            {"run_id": "job-beh3", "trial_id": "job-beh3-t3__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
            {"run_id": "job-sbx", "trial_id": "job-sbx-t1__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
        ],
        "q": [
            _rev("job-qtask-t0__0", "hack_task", task_name="custom/t0", task_checksum="cs-t0"),
            _rev("job-beh1-t1__0", "hack_behavior"),
            _rev("job-beh3-t1__0", "hack_behavior"),
            _rev("job-beh3-t2__0", "hack_behavior"),
            _rev("job-beh3-t3__0", "hack_behavior"),
            _rev("job-sbx-t1__0", "hack_sandbox"),
        ],
        "qt": [{"task_name": "custom/t0", "task_checksum": "cs-t0", "event_type": "quarantined"}],
        "g": [{"run_id": rid, "verdict": "no_detectable_change"} for rid in ("job-qtask", "job-beh1", "job-beh3", "job-sbx", "job-can")],
    }
    fake_gate_env(monkeypatch, tables, logged_runs=[])

    for ok_run in ("job-qtask", "job-beh1"):
        res = draft_change.draft_change(
            action="promote_baseline", env=ENV, change_id=f"promote-ok-{ok_run}",
            base_release=env_dirs["base_release"], installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"], inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"], run_id=ok_run, accepted_on="2026-12-10",
            reason="Eligible under v2/v3 quarantine and 5% rule",
            trials_table="t", integrity_table="i", gate_results_table="g",
            review_dataset="q", quarantine_table="qt", code_dir=str(code_dir),
        )
        assert res["ok"] is True

    for bad_run, match_err in (("job-beh3", "hack"), ("job-sbx", "never a baseline"), ("job-can", "canary")):
        with pytest.raises(ValueError, match=match_err):
            draft_change.draft_change(
                action="promote_baseline", env=ENV, change_id=f"promote-bad-{bad_run}",
                base_release=env_dirs["base_release"], installed_digest=env_dirs["installed_digest"],
                releases_volume=env_dirs["releases_volume"], inputs_volume=env_dirs["inputs_volume"],
                changes_volume=env_dirs["changes_volume"], run_id=bad_run, accepted_on="2026-12-10",
                reason="Should be refused",
                trials_table="t", integrity_table="i", gate_results_table="g",
                review_dataset="q", quarantine_table="qt", code_dir=str(code_dir),
            )


# ---------------------------------------------------------------------------
# action="upgrade" (release-only upgrade drafting via cap-draft-change)
# ---------------------------------------------------------------------------


def _setup_upgrade_env(tmp_path: Path, *, tamper_target: bool = False) -> dict[str, Any]:
    env_dirs = _setup_env(tmp_path)
    target_release = _make_release_zip(
        env_dirs["releases_volume"],
        extra_paths=["docs/next-release-marker.txt"],
        tamper_manifest=tamper_target,
    )
    assert target_release != env_dirs["base_release"]
    env_dirs["target_release"] = target_release
    env_dirs["expected_id"] = f"up-{env_dirs['base_release'][:12]}-{target_release[:12]}"
    return env_dirs


def test_upgrade_action_drafts_valid_change_set_loadable_by_changes_py(tmp_path: Path) -> None:
    """Happy path: empty change_id auto-names up-<from12>-<to12>, drafts zero-file upgrade_only change set, skips external-name audit."""
    env_dirs = _setup_upgrade_env(tmp_path)
    api_calls: list[str] = []

    res = draft_change.draft_change(
        action="upgrade",
        env=ENV,
        change_id="",
        base_release=env_dirs["base_release"],
        target_release=env_dirs["target_release"],
        installed_digest=env_dirs["installed_digest"],
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
        external_name_api_get=lambda path, query=None: api_calls.append(path),
    )
    assert api_calls == []
    assert res["ok"] is True
    assert res["status"] == "drafted"
    assert res["upgrade_only"] is True
    assert res["id"] == env_dirs["expected_id"]
    assert res["files"] == []
    assert res["base"] == [env_dirs["base_release"], env_dirs["installed_digest"]]
    assert res["tree"] == [env_dirs["target_release"], env_dirs["installed_digest"]]

    change_dir = env_dirs["changes_volume"] / env_dirs["expected_id"]
    assert sorted(p.name for p in change_dir.iterdir()) == ["change.json"]
    doc = json.loads((change_dir / "change.json").read_text(encoding="utf-8"))
    assert doc["base"] == {"release": env_dirs["base_release"], "inputs": env_dirs["installed_digest"]}
    assert doc["tree"] == {"release": env_dirs["target_release"], "inputs": env_dirs["installed_digest"]}

    # Verify the target release's changes.py can load and apply the drafted change cleanly.
    target_dir = tmp_path / "verify_target"
    draft_change._extract_verified_release(env_dirs["releases_volume"], env_dirs["target_release"], target_dir)
    rel_changes = draft_change._load_verified_changes_module(target_dir)
    loaded = rel_changes.load_change(change_dir, ENV)
    assert loaded.base == (env_dirs["base_release"], env_dirs["installed_digest"])
    assert loaded.tree == (env_dirs["target_release"], env_dirs["installed_digest"])
    installed_dir = env_dirs["inputs_volume"] / ENV / env_dirs["installed_digest"]
    old_tree = rel_changes.read_tree(installed_dir, ENV, (installed_dir / "INPUTS").read_bytes())
    rel_paths = {
        line.split(" ", 2)[2]
        for line in (target_dir / "MANIFEST").read_text(encoding="utf-8").splitlines()
        if line
    }
    new_tree = rel_changes.apply_change(
        old_tree, env_dirs["base_release"], loaded, env_dirs["target_release"], rel_paths, env=ENV
    )
    assert new_tree == old_tree


def test_upgrade_action_supports_v0_installed_inputs_when_digest_empty(tmp_path: Path) -> None:
    """When installed_digest is empty (version 0 install), upgrade reads releases/config/<env>/."""
    env_dirs = _setup_upgrade_env(tmp_path)
    _write_config_files(env_dirs["releases_volume"], env=ENV)
    res = draft_change.draft_change(
        action="upgrade",
        env=ENV,
        change_id=env_dirs["expected_id"],
        base_release=env_dirs["base_release"],
        target_release=env_dirs["target_release"],
        installed_digest="",
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    assert res["ok"] is True
    assert res["status"] == "drafted"
    assert res["files"] == []
    assert res["tree"][0] == env_dirs["target_release"]
    assert res["base"][0] == env_dirs["base_release"]
    assert res["base"][1] == res["tree"][1]


def test_upgrade_action_idempotent_on_identical_draft_and_refuses_mismatch_or_extra_files(tmp_path: Path) -> None:
    """Identical existing up-<from12>-<to12>/change.json returns status='already'; modified bytes or extra files are refused."""
    env_dirs = _setup_upgrade_env(tmp_path)
    kwargs = dict(
        action="upgrade",
        env=ENV,
        change_id="",
        base_release=env_dirs["base_release"],
        target_release=env_dirs["target_release"],
        installed_digest=env_dirs["installed_digest"],
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    first = draft_change.draft_change(**kwargs)
    assert first["status"] == "drafted"
    second = draft_change.draft_change(**kwargs)
    assert second["ok"] is True and second["status"] == "already"

    # Extra file in existing upgrade folder must be refused.
    change_dir = env_dirs["changes_volume"] / env_dirs["expected_id"]
    extra = change_dir / "extra.txt"
    extra.write_text("stray\n", encoding="utf-8")
    with pytest.raises(ValueError, match="does not match this upgrade draft"):
        draft_change.draft_change(**kwargs)
    extra.unlink()

    # Modified change.json bytes must be refused.
    (change_dir / "change.json").write_text('{"tampered": true}\n', encoding="utf-8")
    with pytest.raises(ValueError, match="does not match this upgrade draft"):
        draft_change.draft_change(**kwargs)


def test_upgrade_action_refuses_other_change_moving_same_releases(tmp_path: Path) -> None:
    """Another change set already moving base_release -> target_release is refused (bootstrap.py:other_changes parity)."""
    env_dirs = _setup_upgrade_env(tmp_path)
    other = env_dirs["changes_volume"] / "custom-upgrade-move"
    other.mkdir()
    (other / "change.json").write_text(
        json.dumps({"base": {"release": env_dirs["base_release"]}, "tree": {"release": env_dirs["target_release"]}}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="other change set\\(s\\) already move.*custom-upgrade-move"):
        draft_change.draft_change(
            action="upgrade",
            env=ENV,
            change_id="",
            base_release=env_dirs["base_release"],
            target_release=env_dirs["target_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )


def test_upgrade_action_validation_refusals(tmp_path: Path) -> None:
    """Refuse same release, bad/traversal target_release, mismatched change_id, and target_release on non-upgrade actions."""
    env_dirs = _setup_upgrade_env(tmp_path)
    base_kwargs = dict(
        env=ENV,
        base_release=env_dirs["base_release"],
        installed_digest=env_dirs["installed_digest"],
        releases_volume=env_dirs["releases_volume"],
        inputs_volume=env_dirs["inputs_volume"],
        changes_volume=env_dirs["changes_volume"],
    )
    with pytest.raises(ValueError, match="no-op upgrade refused"):
        draft_change.draft_change(action="upgrade", change_id="", target_release=env_dirs["base_release"], **base_kwargs)
    with pytest.raises(ValueError, match="invalid target_release"):
        draft_change.draft_change(action="upgrade", change_id="", target_release="../escape", **base_kwargs)
    with pytest.raises(ValueError, match="invalid target_release"):
        draft_change.draft_change(action="upgrade", change_id="", target_release="not-64-hex", **base_kwargs)
    with pytest.raises(ValueError, match="invalid change_id.*expected"):
        draft_change.draft_change(
            action="upgrade", change_id="wrong-id", target_release=env_dirs["target_release"], **base_kwargs
        )
    with pytest.raises(ValueError, match="target_release applies to action='upgrade' only"):
        draft_change.draft_change(
            action="edit_inputs",
            change_id="edit-1",
            target_release=env_dirs["target_release"],
            edits_json="[]",
            **base_kwargs,
        )


def test_upgrade_action_refuses_tampered_target_release_zip(tmp_path: Path) -> None:
    """A tampered target release zip (MANIFEST SHA-256 mismatch) fails closed before drafting anything."""
    env_dirs = _setup_upgrade_env(tmp_path, tamper_target=True)
    with pytest.raises(ValueError, match="MANIFEST SHA-256 mismatch"):
        draft_change.draft_change(
            action="upgrade",
            env=ENV,
            change_id="",
            base_release=env_dirs["base_release"],
            target_release=env_dirs["target_release"],
            installed_digest=env_dirs["installed_digest"],
            releases_volume=env_dirs["releases_volume"],
            inputs_volume=env_dirs["inputs_volume"],
            changes_volume=env_dirs["changes_volume"],
        )
    assert not (env_dirs["changes_volume"] / env_dirs["expected_id"]).exists()


def test_job_run_drafts_upgrade_with_empty_change_id(tmp_path: Path, run_like_job: Any) -> None:
    """End-to-end Job invocation via cap_kit_evals.run isolation drafts up-<from12>-<to12> cleanly."""
    env_dirs = _setup_upgrade_env(tmp_path)
    proc = run_like_job(
        DRAFT_CHANGE_PY, "--env", ENV, *_volume_args(env_dirs),
        "--action", "upgrade", "--change-id", "",
        "--base-release", env_dirs["base_release"],
        "--target-release", env_dirs["target_release"],
        "--installed-digest", env_dirs["installed_digest"],
    )
    payload = _job_payload(proc)
    assert proc.returncode == 0, proc.stderr[-1500:]
    assert payload["ok"] is True
    assert payload["status"] == "drafted"
    assert payload["id"] == env_dirs["expected_id"]
    assert payload["files"] == []
    assert (env_dirs["changes_volume"] / env_dirs["expected_id"] / "change.json").is_file()

