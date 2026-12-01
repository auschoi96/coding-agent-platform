"""Unit, security, traversal, and bundle contract tests for `cap_harbor.draft_change` and `cap_draft_change`."""

from __future__ import annotations

import copy
import hashlib
import json
import re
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

CHANGES_PY_SRC = REPO_ROOT / "ops" / "cap_kit_ops" / "changes.py"
JOBS_YML = REPO_ROOT / "bundles" / "evals" / "resources" / "jobs.yml"
ENV = "dev"
COMMIT_SHA = "a" * 40


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_release_zip(releases_vol: Path, *, extra_paths: list[str] | None = None, tamper_manifest: bool = False) -> str:
    """Create a valid release zip under `<releases_vol>/<base_release>/cap-kit-test.zip` and return `base_release`."""
    changes_bytes = CHANGES_PY_SRC.read_bytes()
    commit_bytes = f"{COMMIT_SHA}\n".encode("utf-8")
    entries: list[tuple[str, str, bytes]] = [
        ("COMMIT", "100644", commit_bytes),
        ("ops/cap_kit_ops/changes.py", "100644", changes_bytes),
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
        "--trials-table=${var.catalog}.cap_evals.harbor_trials",
        "--integrity-table=${var.catalog}.cap_evals.harbor_integrity",
        "--gate-results-table=${var.catalog}.cap_evals.harbor_gate_results",
        "--review-dataset=${var.catalog}.cap_evals.integrity_review",
        "--code-dir=@kit/evals/harbor",
    ):
        assert required_static in wheel_args, f"missing {required_static} in python_wheel_task.parameters"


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
    with zipfile.ZipFile(zip_path, "w") as zout:
        zout.writestr("MANIFEST", manifest_bytes)
        zout.writestr("COMMIT", commit_bytes)
        zout.writestr("ops/cap_kit_ops/changes.py", b"import sys; sys.exit(0)  # tampered\n")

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
        ],
        "i": [],
        "q": [],
        "g": [
            {"run_id": "job-inc-spark", "verdict": "Incomplete"},
            {"run_id": "job-safe-spark", "verdict": "Safe"},
        ],
    }
    fake_gate_env(monkeypatch, tables, logged_runs=["job-inc-spark", "job-safe-spark"])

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

    # Case A2: two digest lines for ops/cap_kit_ops/changes.py in a valid MANIFEST (sha256 == base_release)
    dup_manifest = (
        f"100644 {changes_sha} ops/cap_kit_ops/changes.py\n"
        f"100644 {changes_sha} ops/cap_kit_ops/changes.py\n"
    ).encode("utf-8")
    dup_release = hashlib.sha256(dup_manifest).hexdigest()
    dup_vol = tmp_path / "releases_dup"
    (dup_vol / dup_release).mkdir(parents=True)
    with zipfile.ZipFile(dup_vol / dup_release / "cap-kit-dup.zip", "w") as zf:
        zf.writestr("MANIFEST", dup_manifest)
        zf.writestr("ops/cap_kit_ops/changes.py", changes_bytes)

    dup_dest = tmp_path / "dest_dup"
    with pytest.raises(ValueError, match="SHA-256 does not match MANIFEST"):
        draft_change._extract_verified_release(dup_vol, dup_release, dup_dest)
    assert not dup_dest.exists()

    # Case A3: MANIFEST only lists a suffix-matching path (extra/ops/cap_kit_ops/changes.py), no exact path
    suffix_manifest = f"100644 {changes_sha} extra/ops/cap_kit_ops/changes.py\n".encode("utf-8")
    suffix_release = hashlib.sha256(suffix_manifest).hexdigest()
    suffix_vol = tmp_path / "releases_suffix"
    (suffix_vol / suffix_release).mkdir(parents=True)
    with zipfile.ZipFile(suffix_vol / suffix_release / "cap-kit-suffix.zip", "w") as zf:
        zf.writestr("MANIFEST", suffix_manifest)
        zf.writestr("ops/cap_kit_ops/changes.py", changes_bytes)

    suffix_dest = tmp_path / "dest_suffix"
    with pytest.raises(ValueError, match="SHA-256 does not match MANIFEST"):
        draft_change._extract_verified_release(suffix_vol, suffix_release, suffix_dest)
    assert not suffix_dest.exists()


# ==============================================================================
# Release L1a: edit_inputs & set_harness_models tests
# ==============================================================================

MODEL_SERVICES_YML_SRC = REPO_ROOT / "bundles" / "core" / "resources" / "model_services.yml"
MODEL_SERVICES_DEV_YML_SRC = REPO_ROOT / "bundles" / "core" / "resources" / "model_services_dev.yml"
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
    with pytest.raises(ValueError, match="not a defined model service"):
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
    with pytest.raises(ValueError, match="not a defined model service"):
        _run(
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "model_services": ["test_cat.cap_gateway.does_not_exist"],
                "default_models": {"default_model": "test_cat.cap_gateway.does_not_exist"},
            },
            "ref-unknown-svc",
        )

    # 3. Wrong catalog
    with pytest.raises(ValueError, match="not in installed catalog"):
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
    with pytest.raises(ValueError, match="not in granted org services"):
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


def test_coding_agent_update_mask_matches_terraform_drift_check() -> None:
    """Fix 1 (kills M18): CODING_AGENT_UPDATE_MASK_KEYS stays in exact step with coding_agent_config.tf update_mask."""
    tf_text = CODING_AGENT_CONFIG_TF.read_text(encoding="utf-8")
    matches = re.findall(r'update_mask\s*=\s*\[\s*"([^"]+)"\s*\]', tf_text)
    assert len(matches) == 1, f"expected 1 update_mask declaration in coding_agent_config.tf, found {matches}"
    tf_fields = frozenset(field.strip() for field in matches[0].split(",") if field.strip())
    assert tf_fields == draft_change.CODING_AGENT_UPDATE_MASK_KEYS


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
    assert tf_special == frozenset({"trace_view_days", "grant_policies"})

    # Bundle names must stay in step with modules/bundle-vars/main.tf.
    assert _parse_hcl_str_list(bundle_vars_text, "bundle_names") == draft_change.KIT_BUNDLES


def test_kit_default_model_services_matches_model_services_yml() -> None:
    """Fix 8: KIT_DEFAULT_MODEL_SERVICES equals bundles/core/resources/model_services.yml service names minus cap_assistant."""
    doc = yaml.safe_load(MODEL_SERVICES_YML_SRC.read_text(encoding="utf-8"))
    svc_map = doc["resources"]["model_services"]
    service_names = frozenset(str(val.get("model_service_id") or key) for key, val in svc_map.items())
    assert "cap_assistant" in service_names
    assert draft_change.ADMIN_ONLY_MODEL_SERVICES == frozenset({"cap_assistant"})
    assert draft_change.KIT_DEFAULT_MODEL_SERVICES == service_names - draft_change.ADMIN_ONLY_MODEL_SERVICES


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
    cfg_doc["smart_defaults"] = {
        "tiers": [
            {
                "name": "standard",
                "description": "Default — everyday coding",
                "recommended_model": "test_cat.cap_gateway.coding_default",
            }
        ],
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

    # 2. Historical SKILL.md with ZWJ (U+200D) -> ALLOWED!
    zwj_skill_md = "---\nname: my-skill\ndescription: Multilingual & emoji \U0001f468\u200d\U0001f4bb\n---\nBody with ZWJ \u200d allowed.\n"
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
