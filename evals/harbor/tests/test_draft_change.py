"""Unit, security, traversal, and bundle contract tests for `cap_harbor.draft_change` and `cap_draft_change`."""

from __future__ import annotations

import hashlib
import json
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
    wheel_args = set(wheel_task["parameters"])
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
