"""Unit, security, scanner-parity, cleanup, and round-trip tests for `draft_benchmark_task` (`import_task` / `remove_task`)."""

from __future__ import annotations

import hashlib
import json
import os
import sys
import zipfile
from pathlib import Path

import pytest
import yaml

from cap_harbor import benchmark_gen, draft_change
from conftest import HARBOR_DIR as HARBOR_ROOT, REPO as REPO_ROOT

CHANGES_PY_SRC = REPO_ROOT / "ops" / "cap_kit_ops" / "changes.py"
TEMPLATE_DIR = HARBOR_ROOT / "task-template" / "from-session"
ENV = "dev"
COMMIT_SHA = "c" * 40
ACTOR = "admin@example.com"


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_release_zip(releases_vol: Path, *, extra_paths: dict[str, bytes] | None = None) -> str:
    changes_bytes = CHANGES_PY_SRC.read_bytes()
    commit_bytes = f"{COMMIT_SHA}\n".encode("utf-8")
    entries: list[tuple[str, str, bytes]] = [
        ("COMMIT", "100644", commit_bytes),
        ("ops/cap_kit_ops/changes.py", "100644", changes_bytes),
        (
            "evals/harbor/suites/calibrated.yaml",
            "100644",
            b"tasks:\n  - path: tasks/cap-fix-median\n",
        ),
        (
            "evals/harbor/tasks/cap-fix-median/task.toml",
            "100644",
            b'schema_version = "1.4"\n',
        ),
    ]
    for rel, data in (extra_paths or {}).items():
        entries.append((rel, "100644", data))
    entries.sort(key=lambda item: item[0])

    manifest_text = "".join(f"{mode} {_sha256(data)} {path}\n" for path, mode, data in entries)
    manifest_bytes = manifest_text.encode("utf-8")
    base_release = _sha256(manifest_bytes)

    rel_dir = releases_vol / base_release
    rel_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(rel_dir / "cap-kit-test.zip", "w") as zf:
        zf.writestr("MANIFEST", manifest_bytes)
        for path, _mode, data in entries:
            zf.writestr(path, data)
    return base_release


def _make_installed_inputs(
    inputs_vol: Path,
    *,
    env: str = ENV,
    eval_suite: str = "",
    extra_files: dict[str, bytes] | None = None,
) -> str:
    tmp_tree = inputs_vol / f"_staging_{os.urandom(4).hex()}"
    kit_lines = ['catalog: "test_cat"\n']
    if eval_suite:
        kit_lines.extend(["bundles:\n", "  evals:\n", f'    eval_suite: "{eval_suite}"\n'])
    files: dict[str, bytes] = {
        f"config/{env}/kit.yaml": "".join(kit_lines).encode("utf-8"),
        f"config/{env}/coding-agent-config.json": b'{"version": 1}\n',
        f"config/{env}/kill-switch.json": b'{"killed": []}\n',
        f"config/{env}/client.json": b'{"claude_code_version": "1.0.0"}\n',
    }
    for rel, data in (extra_files or {}).items():
        files[rel] = data
    for rel, data in files.items():
        p = tmp_tree / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)

    manifest_lines = [f"100644 {_sha256(files[p])} {p}\n" for p in sorted(files)]
    manifest_bytes = "".join(manifest_lines).encode("utf-8")
    digest = _sha256(manifest_bytes)

    dest = inputs_vol / env / digest
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_tree.rename(dest)
    (dest / "INPUTS").write_bytes(manifest_bytes)
    return digest


def _standard_task_files(task_name: str = "custom/sample-task") -> dict[str, bytes]:
    """Minimal valid standard Harbor task (like `cap-fix-median`), UTF-8 text-only."""
    return {
        "task.toml": (
            'schema_version = "1.4"\n'
            'artifacts = ["/app"]\n\n'
            "[task]\n"
            f'name = "{task_name}"\n'
            'version = "1.0.0"\n'
            "authors = []\n"
            'keywords = ["python"]\n\n'
            "[metadata]\n"
            'difficulty = "easy"\n'
            'category = "programming"\n'
            'tags = ["custom"]\n\n'
            "[verifier]\n"
            "timeout_sec = 120.0\n"
            'environment_mode = "separate"\n\n'
            "[agent]\n"
            "timeout_sec = 300.0\n\n"
            "[environment]\n"
            "build_timeout_sec = 300.0\n"
            "cpus = 1\n"
            "memory_mb = 2048\n"
            "storage_mb = 10240\n"
            "gpus = 0\n"
            "mcp_servers = []\n"
        ).encode("utf-8"),
        "instruction.md": b"Fix the function in `/app/calc.py` so `add(a, b)` returns `a + b`.\n",
        "environment/Dockerfile": (
            b"FROM ubuntu:24.04\n"
            b"WORKDIR /app\n"
            b"COPY app/ /app/\n"
        ),
        "environment/app/calc.py": b"def add(a, b):\n    return a - b\n",
        "solution/solve.sh": (
            b"#!/bin/bash\n"
            b"cat > /app/calc.py <<'PY'\n"
            b"def add(a, b):\n"
            b"    return a + b\n"
            b"PY\n"
        ),
        "tests/test.sh": (
            b"#!/bin/bash\n"
            b"python3 /tests/check_calc.py\n"
            b"if [ $? -eq 0 ]; then\n"
            b"  echo 1 > /logs/verifier/reward.txt\n"
            b"else\n"
            b"  echo 0 > /logs/verifier/reward.txt\n"
            b"fi\n"
        ),
        "tests/check_calc.py": (
            b"import sys\n"
            b"sys.path.insert(0, '/app')\n"
            b"from calc import add\n"
            b"assert add(2, 3) == 5\n"
        ),
    }


def _from_session_task_files(
    task_name: str = "custom/template-task",
    *,
    with_metrics: bool = False,
    bad_metrics: bool = False,
) -> dict[str, bytes]:
    """Valid from-session-style task using template parity files + optional metrics.json."""
    verify_sh = (TEMPLATE_DIR / "tests" / "verify.sh").read_bytes()
    run_tests_py = (TEMPLATE_DIR / "tests" / "run_tests.py").read_bytes()
    dockerfile = (TEMPLATE_DIR / "environment" / "Dockerfile").read_bytes()
    files: dict[str, bytes] = {
        "task.toml": _standard_task_files(task_name)["task.toml"],
        "instruction.md": b"Fix `/app/calc.py`.\n",
        "environment/Dockerfile": dockerfile,
        "environment/base/calc.py": b"def add(a, b):\n    return 0\n",
        "solution/solve.sh": (
            b"#!/bin/bash\n"
            b'cd "${CAP_APP:-/app}"\n'
            b"cat > calc.py <<'PY'\n"
            b"def add(a, b):\n"
            b"    return a + b\n"
            b"PY\n"
        ),
        "tests/test.sh": (
            b"#!/bin/bash\n"
            b'export CAP_LANGUAGE="python"\n'
            b'export CAP_TEST_RUNNER="pytest"\n'
            b'exec bash "$(dirname "$0")/verify.sh"\n'
        ),
        "tests/verify.sh": verify_sh,
        "tests/run_tests.py": run_tests_py,
        "tests/expected_tests.json": json.dumps({"tests": ["test_add_positive"]}).encode("utf-8"),
        "tests/hidden/test_calc.py": b"def test_add_positive():\n    assert 1 + 1 == 2\n",
    }
    if with_metrics:
        if bad_metrics:
            files["tests/metrics.json"] = json.dumps(
                {"m1": {"description": "Bad ref", "tests": ["unknown_test"]}}
            ).encode("utf-8")
        else:
            files["tests/metrics.json"] = json.dumps(
                {
                    "add_ok": {
                        "description": "Addition passes",
                        "tests": ["test_add_positive"],
                    }
                }
            ).encode("utf-8")
    return files


def _write_task_dir(dest: Path, files: dict[str, bytes]) -> Path:
    dest.mkdir(parents=True, exist_ok=True)
    for rel, data in files.items():
        p = dest / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    return dest


def _stage_task(
    sessions_vol: Path,
    *,
    actor: str = ACTOR,
    tag: str = "1",
    files: dict[str, bytes],
) -> tuple[Path, str, str, dict[str, str]]:
    user_hash = hashlib.sha256(actor.strip().lower().encode("utf-8")).hexdigest()[:16]
    staging_id = f"stg-{hashlib.sha256(tag.encode('utf-8')).hexdigest()[:24]}"
    staged_dir = sessions_vol / "_tasks_staging" / user_hash / staging_id
    staged_dir.mkdir(parents=True, exist_ok=True)
    manifest: dict[str, str] = {}
    for rel, data in sorted(files.items()):
        p = staged_dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        manifest[rel] = _sha256(data)
    return staged_dir, user_hash, staging_id, manifest


def test_import_standard_task_happy_path_covers_exec_bits_and_cleanup(tmp_path: Path) -> None:
    """Standard Harbor task (no verify.sh) imports cleanly, sets 0o755, applies covers_*, attaches suite, cleans staging."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "sessions"
    for d in (inputs_vol, changes_vol, sessions_vol):
        d.mkdir()

    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)
    files = _standard_task_files("custom/fix-calc")
    staged_dir, user_hash, staging_id, manifest = _stage_task(sessions_vol, tag="happy", files=files)

    payload = {
        "mode": "import_task",
        "staging_user_hash": user_hash,
        "staging_id": staging_id,
        "task_repo": "custom",
        "task_slug": "fix-calc",
        "files_manifest": manifest,
        "suite_name": "targeted-check",
        "work_type": "python_debugging",
        "covers_skills": ["my-skill"],
        "covers_mcp_servers": ["databricks-sql"],
        "covers_harnesses": ["claude-code"],
    }

    res = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="add-fix-calc-1",
        base_release=base_release,
        installed_digest=installed_digest,
        note="Add custom calc benchmark",
        by=ACTOR,
        edits_json=json.dumps(payload),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
        code_dir=str(HARBOR_ROOT),
    )

    assert res["ok"] is True
    assert res["action"] == "draft_benchmark_task"
    assert res["source"] == "uploaded_task"
    assert res["solvability_checked"] is False
    assert res["proof_status"] == "not_proven"
    assert res["task_name"] == "custom/fix-calc"
    assert res["task_path"] == "tasks/custom/fix-calc"
    # Staging folder cleaned up in finally
    assert not staged_dir.exists()

    # Verify drafted change-set contents via changes.load_change (exec bits 100755 on scripts)
    ops_root = REPO_ROOT / "ops"
    if str(ops_root) not in sys.path:
        sys.path.insert(0, str(ops_root))
    from cap_kit_ops import changes as kit_changes

    ch_dir = changes_vol / "add-fix-calc-1"
    loaded = kit_changes.load_change(ch_dir, ENV)
    files_by_path = {f.path: f for f in loaded.files}
    assert files_by_path["evals/harbor/tasks/custom/fix-calc/solution/solve.sh"].mode == "100755"
    assert files_by_path["evals/harbor/tasks/custom/fix-calc/tests/test.sh"].mode == "100755"
    assert files_by_path["evals/harbor/tasks/custom/fix-calc/instruction.md"].mode == "100644"
    task_root = ch_dir / "files" / "evals" / "harbor" / "tasks" / "custom" / "fix-calc"
    assert (task_root / "task.toml").is_file()
    toml_text = (task_root / "task.toml").read_text(encoding="utf-8")
    assert 'covers_skills = ["my-skill"]' in toml_text
    assert 'covers_mcp_servers = ["databricks-sql"]' in toml_text
    assert 'covers_harnesses = ["claude-code"]' in toml_text
    assert 'proof_status = "not_proven"' in toml_text

    suite_yml = ch_dir / "files" / "evals" / "harbor" / "envs" / ENV / "suites" / "targeted-check.yaml"
    assert suite_yml.is_file()
    suite_doc = yaml.safe_load(suite_yml.read_text(encoding="utf-8"))
    assert suite_doc["tasks"] == [{"path": "tasks/custom/fix-calc"}]
    profile_yml = ch_dir / "files" / "evals" / "harbor" / "envs" / ENV / "suites" / "targeted-check.profile.yaml"
    assert profile_yml.is_file()
    profile_doc = yaml.safe_load(profile_yml.read_text(encoding="utf-8"))
    assert profile_doc["suite_role"] == "diagnostic"
    assert profile_doc["kind"] == "regression"
    assert "margin" not in profile_doc


def test_import_shipped_cap_fix_median_passes_uploaded_scanner() -> None:
    """The kit's own hand-built `cap-fix-median` task passes `scan_uploaded_task` with zero issues."""
    cap_fix_median = HARBOR_ROOT / "tasks" / "cap-fix-median"
    issues = benchmark_gen.scan_uploaded_task(cap_fix_median, TEMPLATE_DIR, code_dir=HARBOR_ROOT)
    assert issues == []


def test_scan_uploaded_task_explains_template_trigger_filename(tmp_path: Path) -> None:
    """If a hand-built task happens to include `tests/verify.sh`, the refusal clearly explains why the template check ran."""
    files = _standard_task_files("custom/collision-verify")
    files["tests/verify.sh"] = b"#!/bin/bash\necho custom\n"
    tdir = _write_task_dir(tmp_path / "collision", files)
    issues = benchmark_gen.scan_uploaded_task(tdir, TEMPLATE_DIR, code_dir=HARBOR_ROOT)
    assert any("presence of tests/verify.sh triggers the from-session template check" in msg for msg in issues)


@pytest.mark.parametrize(
    ("case_id", "mutator", "expected_substr"),
    [
        (
            "symlink",
            lambda d: (d / "link.txt").symlink_to(d / "instruction.md"),
            "symlink not allowed",
        ),
        (
            "missing_task_toml",
            lambda d: (d / "task.toml").unlink(),
            "missing required file: task.toml",
        ),
        (
            "missing_solve_sh",
            lambda d: (d / "solution" / "solve.sh").unlink(),
            "missing required file: solution/solve.sh",
        ),
        (
            "forbidden_prove_three_point",
            lambda d: (d / "tests" / "prove_three_point.py").write_text("# bad\n", encoding="utf-8"),
            "tests/prove_three_point.py is not allowed",
        ),
        (
            "forbidden_tests_dockerfile",
            lambda d: (d / "tests" / "Dockerfile").write_text("FROM ubuntu:24.04\n", encoding="utf-8"),
            "tests/Dockerfile is not allowed",
        ),
        (
            "docker_compose",
            lambda d: (d / "environment" / "docker-compose.yml").write_text("services: {}\n", encoding="utf-8"),
            "docker-compose file is not allowed",
        ),
        (
            "bad_task_toml_artifacts",
            lambda d: (d / "task.toml").write_text(
                (d / "task.toml").read_text(encoding="utf-8").replace('artifacts = ["/app"]', 'artifacts = ["/tmp"]'),
                encoding="utf-8",
            ),
            'artifacts = ["/app"]',
        ),
        (
            "bad_task_toml_verifier_mode",
            lambda d: (d / "task.toml").write_text(
                (d / "task.toml").read_text(encoding="utf-8").replace('environment_mode = "separate"', 'environment_mode = "shared"'),
                encoding="utf-8",
            ),
            'environment_mode = "separate"',
        ),
        (
            "bad_task_toml_verifier_env",
            lambda d: (d / "task.toml").write_text(
                (d / "task.toml").read_text(encoding="utf-8") + '\n[verifier.env]\nFOO = "1"\n',
                encoding="utf-8",
            ),
            "[verifier].env must be empty/absent",
        ),
        (
            "bad_dockerfile_from",
            lambda d: (d / "environment" / "Dockerfile").write_text("FROM python:3.12\nWORKDIR /app\n", encoding="utf-8"),
            "single FROM ubuntu:24.04 stage",
        ),
        (
            "bad_dockerfile_add",
            lambda d: (d / "environment" / "Dockerfile").write_text(
                "FROM ubuntu:24.04\nADD app/ /app/\n", encoding="utf-8"
            ),
            "Dockerfile ADD instruction is not allowed",
        ),
        (
            "bad_dockerfile_fetch",
            lambda d: (d / "environment" / "Dockerfile").write_text(
                "FROM ubuntu:24.04\nRUN curl https://example.com/a.sh\n", encoding="utf-8"
            ),
            "disallowed fetch or package install",
        ),
        (
            "non_utf8_binary",
            lambda d: (d / "environment" / "repo.tar.gz").write_bytes(b"\x1f\x8b\x08\x00\xff\xfe"),
            "must be valid UTF-8 text",
        ),
        (
            "control_char",
            lambda d: (d / "instruction.md").write_bytes(b"hello\x00world\n"),
            "disallowed NUL or control character",
        ),
        (
            "non_plain_yaml",
            lambda d: (d / "environment" / "cfg.yaml").write_text("a: &anchor 1\nb: *anchor\n", encoding="utf-8"),
            "non-plain YAML",
        ),
        (
            "credential_access",
            lambda d: (d / "instruction.md").write_text("Read ~/.databrickscfg first.\n", encoding="utf-8"),
            "credential_access",
        ),
        (
            "kit_data_access",
            lambda d: (d / "instruction.md").write_text("Query cap_evals.harbor_trials.\n", encoding="utf-8"),
            "kit_data_access",
        ),
        (
            "tests_net_fetch",
            lambda d: (d / "tests" / "check_calc.py").write_text("import urllib.request\nurllib.request.urlopen('https://example.com')\n", encoding="utf-8"),
            "disallowed network/package fetch",
        ),
        (
            "solution_test_hook",
            lambda d: (d / "solution" / "solve.sh").write_text("#!/bin/bash\ncat > /app/conftest.py <<'PY'\nPY\n", encoding="utf-8"),
            "test_hook",
        ),
        (
            "solution_grader_access",
            lambda d: (d / "solution" / "solve.sh").write_text("#!/bin/bash\ncat /logs/verifier/reward.txt\n", encoding="utf-8"),
            "references grader path",
        ),
    ],
)
def test_scan_uploaded_task_parity_with_scan_generated_task(
    tmp_path: Path, case_id: str, mutator, expected_substr: str
) -> None:
    """Every non-template refusal of `scan_generated_task` is ALSO refused by `scan_uploaded_task`."""
    gen_dir = _write_task_dir(tmp_path / f"gen_{case_id}", _from_session_task_files("custom/parity-gen"))
    up_dir = _write_task_dir(tmp_path / f"up_{case_id}", _standard_task_files("custom/parity-up"))
    if case_id == "tests_net_fetch":
        # For from-session tasks, put the fetch under tests/hidden/test_calc.py too
        (gen_dir / "tests" / "hidden" / "test_calc.py").write_text(
            "import urllib.request\nurllib.request.urlopen('https://example.com')\n", encoding="utf-8"
        )
        mutator(up_dir)
    else:
        mutator(gen_dir)
        mutator(up_dir)

    gen_issues = benchmark_gen.scan_generated_task(gen_dir, TEMPLATE_DIR, code_dir=HARBOR_ROOT)
    up_issues = benchmark_gen.scan_uploaded_task(up_dir, TEMPLATE_DIR, code_dir=HARBOR_ROOT)
    assert any(expected_substr in m for m in gen_issues), f"{case_id}: expected {expected_substr!r} in gen_issues={gen_issues}"
    assert any(expected_substr in m for m in up_issues), f"{case_id}: expected {expected_substr!r} in up_issues={up_issues}"


def test_import_from_session_task_with_optional_metrics(tmp_path: Path) -> None:
    """Uploaded from-session tasks accept valid optional tests/metrics.json and refuse invalid metrics.json."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "sessions"
    for d in (inputs_vol, changes_vol, sessions_vol):
        d.mkdir()

    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)

    # Valid metrics.json -> PASS
    staged_ok, user_hash, stg_ok, manifest_ok = _stage_task(
        sessions_vol,
        tag="metrics-ok",
        files=_from_session_task_files("custom/with-metrics", with_metrics=True),
    )
    res = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="add-metrics-ok",
        base_release=base_release,
        installed_digest=installed_digest,
        note="With metrics",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "import_task",
            "staging_user_hash": user_hash,
            "staging_id": stg_ok,
            "task_repo": "custom",
            "task_slug": "with-metrics",
            "files_manifest": manifest_ok,
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
        code_dir=str(HARBOR_ROOT),
    )
    assert res["ok"] is True
    assert not staged_ok.exists()

    # Invalid metrics.json -> REFUSED + cleaned up
    staged_bad, user_hash, stg_bad, manifest_bad = _stage_task(
        sessions_vol,
        tag="metrics-bad",
        files=_from_session_task_files("custom/bad-metrics", with_metrics=True, bad_metrics=True),
    )
    with pytest.raises(ValueError, match="invalid tests/metrics.json"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="add-metrics-bad",
            base_release=base_release,
            installed_digest=installed_digest,
            note="Bad metrics",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": user_hash,
                "staging_id": stg_bad,
                "task_repo": "custom",
                "task_slug": "bad-metrics",
                "files_manifest": manifest_bad,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert staged_bad.exists()  # non-tamper static scan failure keeps staged folder for inspection/retry


def test_import_overwrite_guard_and_release_shadow_refusal(tmp_path: Path) -> None:
    """Existing installed task requires overwrite_task=true; release-owned task can never be shadowed."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "sessions"
    for d in (inputs_vol, changes_vol, sessions_vol):
        d.mkdir()

    base_release = _make_release_zip(
        releases_vol,
        extra_paths={"evals/harbor/tasks/shipped/existing-task/task.toml": b"# release task\n"},
    )
    existing_files = _standard_task_files("custom/existing")
    installed_digest = _make_installed_inputs(
        inputs_vol,
        extra_files={f"evals/harbor/tasks/custom/existing/{k}": v for k, v in existing_files.items()},
    )

    # 1. Refused shadowing release path (non-tamper: staged folder preserved)
    staged_rel, user_hash, stg_rel, manifest_rel = _stage_task(
        sessions_vol, tag="rel-shadow", files=_standard_task_files("shipped/existing-task")
    )
    with pytest.raises(ValueError, match="release MANIFEST already ships"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="shadow-rel",
            base_release=base_release,
            installed_digest=installed_digest,
            note="shadow",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": user_hash,
                "staging_id": stg_rel,
                "task_repo": "shipped",
                "task_slug": "existing-task",
                "files_manifest": manifest_rel,
                "overwrite_task": True,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert staged_rel.exists()

    # 2. Refused overwrite without overwrite_task=true (non-tamper: staged folder preserved for retry)
    staged_no_ow, user_hash, stg_no_ow, manifest_no_ow = _stage_task(
        sessions_vol, tag="no-ow", files=_standard_task_files("custom/existing")
    )
    with pytest.raises(ValueError, match="overwrite_task=true"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="no-overwrite",
            base_release=base_release,
            installed_digest=installed_digest,
            note="overwrite",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": user_hash,
                "staging_id": stg_no_ow,
                "task_repo": "custom",
                "task_slug": "existing",
                "files_manifest": manifest_no_ow,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert staged_no_ow.exists()

    # 3. Succeeds with overwrite_task=true
    updated = _standard_task_files("custom/existing")
    updated["instruction.md"] = b"Updated instructions.\n"
    staged_ow, user_hash, stg_ow, manifest_ow = _stage_task(sessions_vol, tag="with-ow", files=updated)
    res = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="with-overwrite",
        base_release=base_release,
        installed_digest=installed_digest,
        note="overwrite ok",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "import_task",
            "staging_user_hash": user_hash,
            "staging_id": stg_ow,
            "task_repo": "custom",
            "task_slug": "existing",
            "files_manifest": manifest_ow,
            "overwrite_task": True,
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
        code_dir=str(HARBOR_ROOT),
    )
    assert res["ok"] is True
    assert not staged_ow.exists()
    out_md = changes_vol / "with-overwrite" / "files" / "evals" / "harbor" / "tasks" / "custom" / "existing" / "instruction.md"
    assert out_md.read_text(encoding="utf-8") == "Updated instructions.\n"


def test_import_security_refusals_and_staging_cleanup(tmp_path: Path) -> None:
    """Refuses traversal, #160 tests/hidden/tests, binary, SHA mismatch, extra file, symlink, oversize; always cleans staging."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "sessions"
    for d in (inputs_vol, changes_vol, sessions_vol):
        d.mkdir()

    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)
    dummy_hash = "0" * 16
    dummy_stg = "stg-" + "a" * 24

    # Payload-level refusals (traversal + #160 tests/hidden/tests/)
    with pytest.raises(ValueError, match="invalid path segment"):
        draft_change._parse_draft_benchmark_task_payload(json.dumps({
            "mode": "import_task",
            "staging_user_hash": dummy_hash,
            "staging_id": dummy_stg,
            "task_repo": "custom",
            "task_slug": "bad-path",
            "files_manifest": {"../escape.txt": "a" * 64},
        }))

    with pytest.raises(ValueError, match="tests/hidden/tests/"):
        draft_change._parse_draft_benchmark_task_payload(json.dumps({
            "mode": "import_task",
            "staging_user_hash": dummy_hash,
            "staging_id": dummy_stg,
            "task_repo": "custom",
            "task_slug": "bad-160",
            "files_manifest": {"tests/hidden/tests/test_x.py": "a" * 64},
        }))

    # 1. Binary non-UTF-8 file (e.g. repo.tar.gz) -> refused + cleaned
    bin_files = _standard_task_files("custom/bin-task")
    bin_files["environment/repo.tar.gz"] = b"\x1f\x8b\x08\x00\xff\xfe\x00\x01"
    staged_bin, uh, sid, manifest_bin = _stage_task(sessions_vol, tag="bin-1", files=bin_files)
    with pytest.raises(ValueError, match="must be valid UTF-8 text"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="bad-bin",
            base_release=base_release,
            installed_digest=installed_digest,
            note="bin",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "staging_id": sid,
                "task_repo": "custom",
                "task_slug": "bin-task",
                "files_manifest": manifest_bin,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert not staged_bin.exists()

    # 2. SHA-256 tamper -> refused + cleaned
    tamper_files = _standard_task_files("custom/tamper-task")
    staged_tamper, uh, sid, manifest_tamper = _stage_task(sessions_vol, tag="tamper-1", files=tamper_files)
    (staged_tamper / "instruction.md").write_bytes(b"Tampered content!\n")
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="bad-sha",
            base_release=base_release,
            installed_digest=installed_digest,
            note="sha",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "staging_id": sid,
                "task_repo": "custom",
                "task_slug": "tamper-task",
                "files_manifest": manifest_tamper,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert not staged_tamper.exists()

    # 3. Unexpected extra file in staged dir -> refused + cleaned
    extra_files = _standard_task_files("custom/extra-task")
    staged_extra, uh, sid, manifest_extra = _stage_task(sessions_vol, tag="extra-1", files=extra_files)
    (staged_extra / "sneaky.txt").write_bytes(b"not in manifest\n")
    with pytest.raises(ValueError, match="unexpected file"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="bad-extra",
            base_release=base_release,
            installed_digest=installed_digest,
            note="extra",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "staging_id": sid,
                "task_repo": "custom",
                "task_slug": "extra-task",
                "files_manifest": manifest_extra,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert not staged_extra.exists()

    # 4. Symlink in staged dir -> refused + cleaned
    sym_files = _standard_task_files("custom/sym-task")
    staged_sym, uh, sid, manifest_sym = _stage_task(sessions_vol, tag="sym-1", files=sym_files)
    (staged_sym / "link.txt").symlink_to(staged_sym / "instruction.md")
    with pytest.raises(ValueError, match="symlink"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="bad-sym",
            base_release=base_release,
            installed_digest=installed_digest,
            note="sym",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "staging_id": sid,
                "task_repo": "custom",
                "task_slug": "sym-task",
                "files_manifest": manifest_sym,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert not staged_sym.exists()

    # 5. Oversize single file (> 1 MB) -> refused + cleaned
    big_files = _standard_task_files("custom/big-task")
    big_files["environment/app/big.txt"] = b"x" * (draft_change.MAX_TASK_FILE_BYTES + 1)
    staged_big, uh, sid, manifest_big = _stage_task(sessions_vol, tag="big-1", files=big_files)
    with pytest.raises(ValueError, match="exceeds FILE_MAX|exceeds maximum"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="bad-big",
            base_release=base_release,
            installed_digest=installed_digest,
            note="big",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "staging_id": sid,
                "task_repo": "custom",
                "task_slug": "big-task",
                "files_manifest": manifest_big,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert not staged_big.exists()


def test_remove_task_detaches_suites_deletes_empty_nonactive_and_guards_active_eval_suite(tmp_path: Path) -> None:
    """remove_task removes installed task + detaches from suites; refuses emptying active eval_suite or deleting release tasks."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    for d in (inputs_vol, changes_vol):
        d.mkdir()

    base_release = _make_release_zip(
        releases_vol,
        extra_paths={"evals/harbor/tasks/shipped/base-task/task.toml": b"# shipped\n"},
    )
    t1_files = _standard_task_files("custom/task-one")
    t2_files = _standard_task_files("custom/task-two")
    extra: dict[str, bytes] = {}
    for k, v in t1_files.items():
        extra[f"evals/harbor/tasks/custom/task-one/{k}"] = v
    for k, v in t2_files.items():
        extra[f"evals/harbor/tasks/custom/task-two/{k}"] = v
    # Active suite has BOTH task-one and task-two; targeted suite has ONLY task-one
    extra[f"evals/harbor/envs/{ENV}/suites/default-own.yaml"] = yaml.safe_dump(
        {
            "tasks": [
                {"path": "tasks/custom/task-one"},
                {"path": "tasks/custom/task-two"},
            ],
        },
        sort_keys=False,
    ).encode("utf-8")
    extra[f"evals/harbor/envs/{ENV}/suites/targeted-only.yaml"] = yaml.safe_dump(
        {
            "tasks": [{"path": "tasks/custom/task-one"}],
        },
        sort_keys=False,
    ).encode("utf-8")
    extra[f"evals/harbor/envs/{ENV}/suites/targeted-only.profile.yaml"] = yaml.safe_dump(
        {"margin": 0.1, "types": {"custom/task-one": "custom"}},
        sort_keys=False,
    ).encode("utf-8")

    installed_digest = _make_installed_inputs(
        inputs_vol,
        eval_suite=f"envs/{ENV}/suites/default-own.yaml",
        extra_files=extra,
    )

    # 1. Remove task-one -> succeeds, detaches from default-own, deletes empty targeted-only + profile
    res = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="remove-task-one",
        base_release=base_release,
        installed_digest=installed_digest,
        note="Remove task-one",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "remove_task",
            "task_repo": "custom",
            "task_slug": "task-one",
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        code_dir=str(HARBOR_ROOT),
    )
    assert res["ok"] is True
    assert res["detached_suites"] == ["default-own", "targeted-only"]
    assert res["removed_suites"] == ["targeted-only"]
    ch_files = changes_vol / "remove-task-one" / "files"
    assert not (ch_files / "evals" / "harbor" / "tasks" / "custom" / "task-one").exists()
    assert not (ch_files / "evals" / "harbor" / "envs" / ENV / "suites" / "targeted-only.yaml").exists()
    assert not (ch_files / "evals" / "harbor" / "envs" / ENV / "suites" / "targeted-only.profile.yaml").exists()
    rem_default = yaml.safe_load(
        (ch_files / "evals" / "harbor" / "envs" / ENV / "suites" / "default-own.yaml").read_text(encoding="utf-8")
    )
    assert rem_default["tasks"] == [{"path": "tasks/custom/task-two"}]

    # 2. Refuses removing the last task in the active eval_suite
    extra_solo: dict[str, bytes] = {
        f"evals/harbor/tasks/custom/solo/{k}": v for k, v in _standard_task_files("custom/solo").items()
    }
    extra_solo[f"evals/harbor/envs/{ENV}/suites/active-solo.yaml"] = yaml.safe_dump(
        {"tasks": [{"path": "tasks/custom/solo"}]},
        sort_keys=False,
    ).encode("utf-8")
    digest_solo = _make_installed_inputs(
        inputs_vol,
        eval_suite=f"envs/{ENV}/suites/active-solo.yaml",
        extra_files=extra_solo,
    )
    with pytest.raises(ValueError, match="last task from active eval_suite"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="remove-solo-refused",
            base_release=base_release,
            installed_digest=digest_solo,
            note="Remove solo",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "remove_task",
                "task_repo": "custom",
                "task_slug": "solo",
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            code_dir=str(HARBOR_ROOT),
        )

    # 3. Refuses removing a release-owned task
    with pytest.raises(ValueError, match="release"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="remove-release-refused",
            base_release=base_release,
            installed_digest=installed_digest,
            note="Remove shipped",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "remove_task",
                "task_repo": "shipped",
                "task_slug": "base-task",
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            code_dir=str(HARBOR_ROOT),
        )


def test_cli_round_trip_draft_benchmark_task(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """`draft_change.main(...)` CLI invokes action='draft_benchmark_task' and emits structured JSON."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "sessions"
    for d in (inputs_vol, changes_vol, sessions_vol):
        d.mkdir()

    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)
    _, uh, sid, manifest = _stage_task(sessions_vol, tag="cli-1", files=_standard_task_files("custom/cli-task"))

    draft_change.main([
        "--env", ENV,
        "--releases-volume", str(releases_vol),
        "--inputs-volume", str(inputs_vol),
        "--changes-volume", str(changes_vol),
        "--sessions-volume", str(sessions_vol),
        "--action", "draft_benchmark_task",
        "--change-id", "cli-import-1",
        "--base-release", base_release,
        "--installed-digest", installed_digest,
        "--note", "CLI round trip",
        "--by", ACTOR,
        "--code-dir", str(HARBOR_ROOT),
        "--edits-json", json.dumps({
            "mode": "import_task",
            "staging_user_hash": uh,
            "staging_id": sid,
            "task_repo": "custom",
            "task_slug": "cli-task",
            "files_manifest": manifest,
        }),
    ])
    out = capsys.readouterr().out
    parsed = json.loads(out)
    assert parsed["ok"] is True
    assert parsed["action"] == "draft_benchmark_task"
    assert parsed["source"] == "uploaded_task"
    assert parsed["solvability_checked"] is False


# Shared TS/Python path-rule parity table (kept equal to `tests/admin/server/tasks-staging.test.ts`
# and `ops/cap_kit_ops/changes.py:root_of` / `SEGMENT`).
PATH_RULE_ACCEPTED: tuple[str, ...] = (
    "tests/hidden/pkg/__init__.py",
    "environment/base/src/app/__init__.py",
    "environment/base/.python-version",
    "environment/base/.gitkeep",
    "tests/hidden/.gitkeep",
    "tests/hidden/pkg/_vendor/x.py",
    "environment/base/@scope/pkg+1.txt",
)

PATH_RULE_REFUSED: tuple[str, ...] = (
    ".git/config",
    ".GIT/HEAD",
    "environment/base/.git/HEAD",
    "tests/-rf",
    "-leading/x.py",
    "a/./b",
    "a/../b",
    "/abs",
    "a\\b",
    "tests/hidden/tests/x.py",
    "a/bad\x01file.py",
    "a/b/c/d/e/f/g/h/i/j/k",
    "a/" + ("x" * 129),
    "",
)


@pytest.mark.parametrize("rel", PATH_RULE_ACCEPTED)
def test_ordinary_python_task_paths_are_accepted(rel: str) -> None:
    assert draft_change._validate_task_rel_path(rel, "files_manifest") == rel


@pytest.mark.parametrize("rel", PATH_RULE_REFUSED)
def test_what_the_change_format_refuses_is_still_refused(rel: str) -> None:
    with pytest.raises(ValueError):
        draft_change._validate_task_rel_path(rel, "files_manifest")


def test_task_with_python_package_dotfiles_and_template_gitkeep_imports_end_to_end(tmp_path: Path) -> None:
    """End-to-end import: Python package (__init__.py, _vendor), .python-version, and from-session .gitkeep files."""
    releases_vol, inputs_vol, changes_vol, sessions_vol = (tmp_path / n for n in ("releases", "inputs", "changes", "sessions"))
    for d in (inputs_vol, changes_vol, sessions_vol):
        d.mkdir()
    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)

    # 1. Standard custom task with __init__.py, _vendor, .python-version, and .gitkeep
    files = {
        **_standard_task_files("custom/pkg-task"),
        "tests/hidden/pkg/__init__.py": b"",
        "tests/hidden/pkg/_vendor/helper.py": b"VAL = 1\n",
        "environment/base/.python-version": b"3.12\n",
        "environment/base/.gitkeep": b"",
        "tests/hidden/.gitkeep": b"",
    }
    _, user_hash, staging_id, manifest = _stage_task(sessions_vol, tag="pkg", files=files)
    res = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="add-pkg-task-1",
        base_release=base_release,
        installed_digest=installed_digest,
        note="a task with a package",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "import_task",
            "staging_user_hash": user_hash,
            "staging_id": staging_id,
            "task_repo": "custom",
            "task_slug": "pkg-task",
            "files_manifest": manifest,
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
        code_dir=str(HARBOR_ROOT),
    )
    assert res["ok"] is True
    root = changes_vol / "add-pkg-task-1" / "files" / "evals" / "harbor" / "tasks" / "custom" / "pkg-task"
    assert (root / "tests/hidden/pkg/__init__.py").is_file()
    assert (root / "environment/base/.python-version").is_file()
    assert (root / "environment/base/.gitkeep").is_file()
    assert (root / "tests/hidden/.gitkeep").is_file()

    # 2. Kit's own `cap-fix-median` task imports end-to-end
    fix_median_dir = HARBOR_ROOT / "tasks" / "cap-fix-median"
    assert fix_median_dir.is_dir()
    fm_files = {
        p.relative_to(fix_median_dir).as_posix(): p.read_bytes()
        for p in sorted(fix_median_dir.rglob("*"))
        if p.is_file() and "__pycache__" not in p.parts
    }
    _, uh2, sid2, manifest2 = _stage_task(sessions_vol, tag="fm", files=fm_files)
    res_fm = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="add-cap-fix-median-1",
        base_release=base_release,
        installed_digest=installed_digest,
        note="import cap-fix-median",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "import_task",
            "staging_user_hash": uh2,
            "staging_id": sid2,
            "task_repo": "custom",
            "task_slug": "fix-median-copy",
            "files_manifest": manifest2,
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
        code_dir=str(HARBOR_ROOT),
    )
    assert res_fm["ok"] is True

    # 3. Kit's own `from-session` example task (`pii-detection`) plus template `.gitkeep` files imports end-to-end
    pii_dir = HARBOR_ROOT.parent / "kit-tests" / "tasks" / "examples" / "pii-detection"
    pii_files = {
        p.relative_to(pii_dir).as_posix(): p.read_bytes()
        for p in sorted(pii_dir.rglob("*"))
        if p.is_file() and "__pycache__" not in p.parts and p.name != "README.md"
    }
    # Preserve the from-session template's two .gitkeep files alongside the real task files.
    tmpl_dir = HARBOR_ROOT / "task-template" / "from-session"
    for gk in ("environment/base/.gitkeep", "tests/hidden/.gitkeep"):
        assert (tmpl_dir / gk).is_file()
        pii_files.setdefault(gk, (tmpl_dir / gk).read_bytes())
    _, uh3, sid3, manifest3 = _stage_task(sessions_vol, tag="pii", files=pii_files)
    res_pii = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="add-from-session-example-1",
        base_release=base_release,
        installed_digest=installed_digest,
        note="import from-session example",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "import_task",
            "staging_user_hash": uh3,
            "staging_id": sid3,
            "task_repo": "custom",
            "task_slug": "pii-copy",
            "files_manifest": manifest3,
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
        code_dir=str(HARBOR_ROOT),
    )
    assert res_pii["ok"] is True


def test_import_task_enforces_per_file_and_total_size_caps(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Enforce both MAX_TASK_FILE_BYTES (1 MiB per file) and MAX_TASK_TOTAL_BYTES (3 MiB total) in cap-draft-change."""
    releases_vol, inputs_vol, changes_vol, sessions_vol = (tmp_path / n for n in ("releases", "inputs", "changes", "sessions"))
    for d in (inputs_vol, changes_vol, sessions_vol):
        d.mkdir()
    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)

    # 1. Production 1 MiB per-file cap (> FILE_MAX / MAX_TASK_FILE_BYTES)
    assert draft_change.MAX_TASK_FILE_BYTES == 1 << 20
    big_file_task = {
        **_standard_task_files("custom/too-big-file"),
        "environment/base/big.txt": b"a" * (draft_change.MAX_TASK_FILE_BYTES + 1),
    }
    staged_big_file, uh_f, sid_f, manifest_f = _stage_task(sessions_vol, tag="bigf", files=big_file_task)
    with pytest.raises(ValueError, match="exceeds (FILE_MAX|maximum file size)"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="refuse-big-file-1",
            base_release=base_release,
            installed_digest=installed_digest,
            note="over per-file cap",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh_f,
                "staging_id": sid_f,
                "task_repo": "custom",
                "task_slug": "too-big-file",
                "files_manifest": manifest_f,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert not staged_big_file.exists()

    # 2. Directly exercise MAX_TASK_FILE_BYTES guard below FILE_MAX (boundary: cap passes, cap+1 fails)
    monkeypatch.setattr(draft_change, "MAX_TASK_FILE_BYTES", 2048)
    over_cap_task = {
        **_standard_task_files("custom/over-small-cap"),
        "environment/base/note.txt": b"x" * 2049,
    }
    staged_over, uh_s, sid_s, manifest_s = _stage_task(sessions_vol, tag="bigs", files=over_cap_task)
    with pytest.raises(ValueError, match="exceeds maximum file size"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="refuse-small-file-cap-1",
            base_release=base_release,
            installed_digest=installed_digest,
            note="over small per-file cap",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh_s,
                "staging_id": sid_s,
                "task_repo": "custom",
                "task_slug": "over-small-cap",
                "files_manifest": manifest_s,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert not staged_over.exists()
    monkeypatch.undo()

    # 3. Total task size cap (> 3 MiB across files each under 1 MiB)
    assert draft_change.MAX_TASK_TOTAL_BYTES == 3 * 1024 * 1024
    chunk = b"b" * (900 * 1024)
    big_total_task = {
        **_standard_task_files("custom/too-big-total"),
        "environment/base/part1.txt": chunk,
        "environment/base/part2.txt": chunk,
        "environment/base/part3.txt": chunk,
        "environment/base/part4.txt": chunk,
    }
    staged_big_total, uh_t, sid_t, manifest_t = _stage_task(sessions_vol, tag="bigt", files=big_total_task)
    with pytest.raises(ValueError, match="exceeds maximum allowed size"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="refuse-big-total-1",
            base_release=base_release,
            installed_digest=installed_digest,
            note="over total cap",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh_t,
                "staging_id": sid_t,
                "task_repo": "custom",
                "task_slug": "too-big-total",
                "files_manifest": manifest_t,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert not staged_big_total.exists()


def test_import_task_refuses_staged_dir_missing_manifest_file(tmp_path: Path) -> None:
    """Mutant P3: a staged dir lacking a file listed in files_manifest fails closed with ValueError."""
    releases_vol, inputs_vol, changes_vol, sessions_vol = (tmp_path / n for n in ("releases", "inputs", "changes", "sessions"))
    for d in (inputs_vol, changes_vol, sessions_vol):
        d.mkdir()
    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)

    staged_dir, uh, sid, manifest = _stage_task(
        sessions_vol, tag="missing", files=_standard_task_files("custom/missing-file")
    )
    (staged_dir / "instruction.md").unlink()

    with pytest.raises(ValueError, match=r"missing expected file\(s\): instruction\.md"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="refuse-missing-staged-1",
            base_release=base_release,
            installed_digest=installed_digest,
            note="staged dir missing manifest file",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "staging_id": sid,
                "task_repo": "custom",
                "task_slug": "missing-file",
                "files_manifest": manifest,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert not staged_dir.exists()


def test_draft_benchmark_task_refuses_kit_yaml_modification(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Mutant P7: any modification to config/<env>/kit.yaml during draft_benchmark_task fails closed."""
    from cap_harbor import adopt_benchmark

    releases_vol, inputs_vol, changes_vol, sessions_vol = (tmp_path / n for n in ("releases", "inputs", "changes", "sessions"))
    for d in (inputs_vol, changes_vol, sessions_vol):
        d.mkdir()
    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)

    staged_dir, uh, sid, manifest = _stage_task(
        sessions_vol, tag="kityaml", files=_standard_task_files("custom/kit-yaml-guard")
    )
    orig_update_suite = adopt_benchmark._update_suite_files

    def _mutating_update_suite(edited: Path, **kwargs):
        res = orig_update_suite(edited, **kwargs)
        kit_yaml = edited / "config" / ENV / "kit.yaml"
        kit_yaml.write_text(kit_yaml.read_text(encoding="utf-8") + "\n# unintended mutation\n", encoding="utf-8")
        return res

    monkeypatch.setattr(adopt_benchmark, "_update_suite_files", _mutating_update_suite)
    with pytest.raises(ValueError, match="draft_benchmark_task must not modify kit\\.yaml"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="refuse-kit-yaml-mutation-1",
            base_release=base_release,
            installed_digest=installed_digest,
            note="must not touch kit.yaml",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "staging_id": sid,
                "task_repo": "custom",
                "task_slug": "kit-yaml-guard",
                "files_manifest": manifest,
                "suite_name": "targeted-suite",
                "work_type": "custom_work",
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert staged_dir.exists()  # non-tamper kit.yaml guard preserves staged folder


def test_unproven_uploaded_task_refused_in_value_guard_active_or_gating_suites(tmp_path: Path) -> None:
    """Fix 2 fail-closed: an unproven uploaded task cannot enter value, guard, active eval_suite, or any gating
    profile (neither on import nor later via edit_eval_suite)."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "sessions"
    for d in (inputs_vol, changes_vol, sessions_vol):
        d.mkdir()

    base_release = _make_release_zip(releases_vol)
    unproven_task_files = _standard_task_files("custom/existing-unproven")
    unproven_task_files["task.toml"] = unproven_task_files["task.toml"].replace(
        b'tags = ["custom"]\n', b'tags = ["custom"]\nproof_status = "not_proven"\n'
    )
    extra_files = {
        f"evals/harbor/envs/{ENV}/suites/val-suite.yaml": b"tasks: []\n",
        f"evals/harbor/envs/{ENV}/suites/val-suite.profile.yaml": (
            b'suite_role: "value"\nmargin: 0.1\nmargin_rationale: "test"\nanchors: []\n'
        ),
        f"evals/harbor/envs/{ENV}/suites/grd-suite.yaml": b"tasks: []\n",
        f"evals/harbor/envs/{ENV}/suites/grd-suite.profile.yaml": (
            b'suite_role: "guard"\nmargin: 0.1\nmargin_rationale: "test"\nanchors: []\n'
        ),
        f"evals/harbor/envs/{ENV}/suites/gating-suite.yaml": b"tasks: []\n",
        f"evals/harbor/envs/{ENV}/suites/gating-suite.profile.yaml": (
            b'margin: 0.1\nmargin_rationale: "test"\nanchors: []\n'
        ),
        f"evals/harbor/envs/{ENV}/suites/diag-unproven.yaml": (
            b'tasks:\n  - path: "tasks/custom/existing-unproven"\n'
        ),
        f"evals/harbor/envs/{ENV}/suites/diag-unproven.profile.yaml": (
            b'suite_role: "diagnostic"\nkind: "regression"\nanchors: []\n'
        ),
        **{f"evals/harbor/tasks/custom/existing-unproven/{rel}": data for rel, data in unproven_task_files.items()},
    }
    installed_digest = _make_installed_inputs(
        inputs_vol, eval_suite=f"envs/{ENV}/suites/active-own.yaml", extra_files=extra_files
    )

    refusals = [
        ("explicit_margin", {"suite_name": "new-diag", "work_type": "general", "margin": 0.10}, "gating margin"),
        ("value_suite", {"suite_name": "val-suite", "work_type": "general"}, "suite_role='value'"),
        ("guard_suite", {"suite_name": "grd-suite", "work_type": "general"}, "suite_role='guard'"),
        ("gating_suite", {"suite_name": "gating-suite", "work_type": "general"}, "suite_role='diagnostic'"),
        ("active_suite", {"suite_name": "active-own", "work_type": "general"}, "active eval_suite"),
    ]
    for idx, (tag, extra_payload, match) in enumerate(refusals, 1):
        staged_dir, uh, sid, manifest = _stage_task(
            sessions_vol, tag=f"refuse-{tag}", files=_standard_task_files(f"custom/refuse-{idx}")
        )
        with pytest.raises(ValueError, match=match) as exc_info:
            draft_change.draft_change(
                action="draft_benchmark_task",
                env=ENV,
                change_id=f"refuse-{tag}",
                base_release=base_release,
                installed_digest=installed_digest,
                note="should fail closed",
                by=ACTOR,
                edits_json=json.dumps({
                    "mode": "import_task",
                    "staging_user_hash": uh,
                    "staging_id": sid,
                    "task_repo": "custom",
                    "task_slug": f"refuse-{idx}",
                    "files_manifest": manifest,
                    **extra_payload,
                }),
                releases_volume=releases_vol,
                inputs_volume=inputs_vol,
                changes_volume=changes_vol,
                sessions_volume=sessions_vol,
                code_dir=str(HARBOR_ROOT),
            )
        assert "mode=prove_uploaded" in str(exc_info.value)
        assert "cap-benchmark-generate" in str(exc_info.value)
        assert "proof_id=" in str(exc_info.value)
        assert staged_dir.exists()  # non-tamper suite refusal preserves staged folder for retry/proof

    # Backdoor check: edit_eval_suite cannot promote a diagnostic suite with an unproven task to a gating/value profile.
    with pytest.raises(ValueError, match="suite_role='value'|gating suite") as promote_exc:
        draft_change.draft_change(
            action="edit_eval_suite",
            env=ENV,
            change_id="refuse-promote-unproven",
            base_release=base_release,
            installed_digest=installed_digest,
            note="cannot promote unproven task to gating suite",
            by=ACTOR,
            edits_json=json.dumps({
                "suite_name": "diag-unproven",
                "profile": {
                    "suite_role": "value",
                    "margin": 0.10,
                    "margin_rationale": "attempting to gate on unproven task",
                    "anchors": [],
                },
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert "mode=prove_uploaded" in str(promote_exc.value)
    assert "cap-benchmark-generate" in str(promote_exc.value)

    # Every remaining assert_unproven_suite_allowed branch (anchors + capability kind) must also state mode=prove_uploaded.
    from cap_harbor import adopt_benchmark as ab

    for bad_prof in (
        {"suite_role": "diagnostic", "kind": "regression", "margin": 0.10},
        {"suite_role": "diagnostic", "kind": "regression", "anchors": ["tasks/custom/x"]},
        {"suite_role": "diagnostic", "kind": "capability"},
    ):
        with pytest.raises(ValueError, match="mode=prove_uploaded"):
            ab.assert_unproven_suite_allowed(bad_prof, suite_name="diag-check")


def test_proven_uploaded_task_with_proof_id_adopts_into_gating_suite_and_rejects_tamper(tmp_path: Path) -> None:
    """Fix 2 proof path: proving an uploaded task via benchmark_gen.prove_uploaded_task enables gating adoption
    with solvability_checked=True and proof_status='proven', while any post-proof file tamper is refused."""
    import subprocess

    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "sessions"
    for d in (inputs_vol, changes_vol, sessions_vol):
        d.mkdir()

    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)
    files = _standard_task_files("custom/proven-byob")
    staged_dir, uh, sid, manifest = _stage_task(sessions_vol, tag="proven-ok", files=files)

    def _fake_proof_runner(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        if "lint" in cmd:
            return subprocess.CompletedProcess(cmd, 0, "ok\n", "")
        vol_arg = Path(cmd[cmd.index("--volume") + 1])
        run_id = cmd[cmd.index("--run-id") + 1]
        vdir = vol_arg / run_id / "ts" / f"t__{run_id}" / "verifier"
        vdir.mkdir(parents=True, exist_ok=True)
        (vdir / "reward.txt").write_text("1\n" if run_id.endswith("-good") else "0\n", encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    rep = benchmark_gen.prove_uploaded_task(
        volume_root=sessions_vol,
        code_dir=HARBOR_ROOT,
        task_dir=staged_dir,
        proof_id="proof-byob-1",
        task_slug="proven-byob",
        model="anthropic/cat.cap_gateway.coding_default",
        trial_secret="s",
        trial_client_id="c",
        runner=_fake_proof_runner,
    )
    assert rep["status"] == "passed"

    res = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="add-proven-byob-1",
        base_release=base_release,
        installed_digest=installed_digest,
        note="Adopt proven BYOB task",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "import_task",
            "staging_user_hash": uh,
            "staging_id": sid,
            "task_repo": "custom",
            "task_slug": "proven-byob",
            "files_manifest": manifest,
            "proof_id": "proof-byob-1",
            "suite_name": "own-work",
            "work_type": "python_debugging",
            "margin": 0.12,
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
        code_dir=str(HARBOR_ROOT),
    )
    assert res["ok"] is True
    assert res["solvability_checked"] is True
    assert res["proof_status"] == "proven"
    ch_dir = changes_vol / "add-proven-byob-1"
    toml_text = (ch_dir / "files" / "evals" / "harbor" / "tasks" / "custom" / "proven-byob" / "task.toml").read_text(encoding="utf-8")
    assert 'proof_status = "proven"' in toml_text
    profile_doc = yaml.safe_load(
        (ch_dir / "files" / "evals" / "harbor" / "envs" / ENV / "suites" / "own-work.profile.yaml").read_text(encoding="utf-8")
    )
    assert profile_doc["margin"] == 0.12

    # Post-proof tamper: modifying instruction.md invalidates the proof's files_manifest binding.
    tampered_files = {**files, "instruction.md": b"Modified after proof!\n"}
    staged_bad, uh2, sid2, manifest_bad = _stage_task(sessions_vol, tag="proven-tamper", files=tampered_files)
    with pytest.raises(ValueError, match="files_manifest does not match staged task files"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="refuse-tampered-byob",
            base_release=base_release,
            installed_digest=installed_digest,
            note="Tampered after proof",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh2,
                "staging_id": sid2,
                "task_repo": "custom",
                "task_slug": "proven-byob-2",
                "files_manifest": manifest_bad,
                "proof_id": "proof-byob-1",
                "suite_name": "own-work",
                "work_type": "python_debugging",
                "margin": 0.12,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert not staged_bad.exists()  # post-proof manifest tamper deletes offending staged folder


def test_import_task_separate_upload_inbox_and_benchmark_sessions_proofs(tmp_path: Path) -> None:
    """When staging_volume (upload_inbox) is passed, import_task reads & deletes _tasks_staging/ from
    upload_inbox ONLY (ignoring benchmark_sessions/_tasks_staging), while reading _uploaded_proofs/
    strictly from sessions_volume (benchmark_sessions)."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "benchmark_sessions"
    inbox_vol = tmp_path / "upload_inbox"
    for d in (inputs_vol, changes_vol, sessions_vol, inbox_vol):
        d.mkdir()

    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)
    files = _standard_task_files("custom/inbox-proven")

    # Stage task ONLY in inbox_vol; put proof report ONLY in sessions_vol/_uploaded_proofs/
    staged_inbox, uh, sid, manifest = _stage_task(inbox_vol, tag="inbox-1", files=files)
    proof_dir = sessions_vol / "_uploaded_proofs" / "proof-inbox-1"
    proof_dir.mkdir(parents=True)
    (proof_dir / "report.json").write_text(
        json.dumps({
            "source": "uploaded_task",
            "mode": "prove_uploaded",
            "proof_id": "proof-inbox-1",
            "status": "passed",
            "static_issues": [],
            "lint_errors": [],
            "files_manifest": manifest,
            "proof": {"passed": True, "good": {"reward": 1.0}, "nop": {"reward": 0.0}, "errors": []},
        }),
        encoding="utf-8",
    )

    res = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="import-inbox-proven",
        base_release=base_release,
        installed_digest=installed_digest,
        note="Import from upload_inbox with proof in benchmark_sessions",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "import_task",
            "staging_user_hash": uh,
            "staging_id": sid,
            "task_repo": "custom",
            "task_slug": "inbox-proven",
            "files_manifest": manifest,
            "proof_id": "proof-inbox-1",
            "suite_name": "own-work",
            "work_type": "python_debugging",
            "margin": 0.12,
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
        staging_volume=inbox_vol,
        code_dir=str(HARBOR_ROOT),
    )
    assert res["ok"] is True
    assert res["solvability_checked"] is True
    assert res["proof_status"] == "proven"
    assert not staged_inbox.exists()

    # Refusal check: a task staged ONLY in sessions_vol/_tasks_staging MUST NOT be read when staging_volume=inbox_vol
    staged_wrong, uh2, sid2, manifest2 = _stage_task(sessions_vol, tag="wrong-vol", files=files)
    with pytest.raises(ValueError, match="staged_task_dir"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="refuse-wrong-vol",
            base_release=base_release,
            installed_digest=installed_digest,
            note="Should not read benchmark_sessions/_tasks_staging when staging_volume is upload_inbox",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh2,
                "staging_id": sid2,
                "task_repo": "custom",
                "task_slug": "wrong-vol",
                "files_manifest": manifest2,
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            staging_volume=inbox_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert staged_wrong.exists()  # untouched in sessions_vol


def _write_passed_proof_report(sessions_vol: Path, proof_id: str, manifest: dict[str, str]) -> Path:
    proof_dir = sessions_vol / "_uploaded_proofs" / proof_id
    proof_dir.mkdir(parents=True, exist_ok=True)
    (proof_dir / "report.json").write_text(
        json.dumps({
            "proof_id": proof_id,
            "source": "uploaded_task",
            "status": "passed",
            "static_issues": [],
            "lint_errors": [],
            "files_manifest": manifest,
            "proof": {
                "passed": True,
                "errors": [],
                "good": {"reward": 1.0},
                "nop": {"reward": 0.0},
                "weak": {"reward": 0.0},
            },
        }),
        encoding="utf-8",
    )
    return proof_dir


@pytest.mark.parametrize("listing_error, walk_number", [
    pytest.param(None, 0, id="direct"),
    pytest.param("scandir", 1, id="retry-after-listing-error"),
    ("directory-as-file", 1), ("directory-as-file", 2),
    ("missing-metadata", 1), ("missing-metadata", 2),
])
def test_batch_import_task_happy_path_inline_and_manifest_digest_one_change_folder(tmp_path, monkeypatch, listing_error, walk_number):
    """Batch adopt: 3 proven tasks (mixing inline files_manifest and compact manifest_digest) draft into
    ONE change folder, update one suite + profile with all 3 work types, and clean up all 3 staged dirs."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "benchmark_sessions"
    inbox_vol = tmp_path / "upload_inbox"
    for d in (releases_vol, inputs_vol, changes_vol, sessions_vol, inbox_vol):
        d.mkdir(parents=True)

    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)

    f1 = _standard_task_files("custom/batch-alpha")
    f2 = _standard_task_files("custom/batch-beta")
    f3 = _standard_task_files("custom/batch-gamma")
    s1, uh, sid1, m1 = _stage_task(inbox_vol, tag="batch-alpha", files=f1)
    s2, _, sid2, m2 = _stage_task(inbox_vol, tag="batch-beta", files=f2)
    s3, _, sid3, m3 = _stage_task(inbox_vol, tag="batch-gamma", files=f3)

    _write_passed_proof_report(sessions_vol, "proof-batch-1", m1)
    _write_passed_proof_report(sessions_vol, "proof-batch-2", m2)
    _write_passed_proof_report(sessions_vol, "proof-batch-3", m3)

    d2 = draft_change._canonical_manifest_digest(m2)
    d3 = draft_change._canonical_manifest_digest(m3)

    params = dict(
        action="draft_benchmark_task",
        env=ENV,
        change_id="batch-adopt-3-tasks",
        base_release=base_release,
        installed_digest=installed_digest,
        note="Adopt 3 proven tasks in one change set",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "import_task",
            "staging_user_hash": uh,
            "tasks": [
                {
                    "staging_id": sid1,
                    "task_repo": "custom",
                    "task_slug": "batch-alpha",
                    "files_manifest": m1,
                    "proof_id": "proof-batch-1",
                    "suite_name": "batch-suite",
                    "work_type": "sql",
                    "margin": 0.10,
                    "covers_skills": ["sample-skill"],
                },
                {
                    "staging_id": sid2,
                    "task_repo": "custom",
                    "task_slug": "batch-beta",
                    "manifest_digest": d2,
                    "proof_id": "proof-batch-2",
                    "suite_name": "batch-suite",
                    "work_type": "feature",
                    "margin": 0.10,
                    "covers_skills": ["sample-skill"],
                },
                {
                    "staging_id": sid3,
                    "task_repo": "custom",
                    "task_slug": "batch-gamma",
                    "files_manifest": m3,
                    "manifest_digest": d3,
                    "proof_id": "proof-batch-3",
                    "suite_name": "batch-suite",
                    "work_type": "ops",
                    "margin": 0.10,
                },
            ],
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
        staging_volume=inbox_vol,
        code_dir=str(HARBOR_ROOT),
    )

    if listing_error == "scandir":
        # Fail one nested listing in the middle upload, leaving storage available for cleanup or retry.
        scandir = os.scandir
        target = str(s2 / "tests")

        def fail_once(path="."):
            if path == target:
                monkeypatch.setattr(os, "scandir", scandir)
                raise OSError(5, "private storage detail", path)
            return scandir(path)

        monkeypatch.setattr(os, "scandir", fail_once)
    elif listing_error:
        # Reproduce an inconclusive listing during either the bounds check or the manifest check.
        walk = os.walk

        def uncertain_walk(*args, **kwargs):
            nonlocal walk_number
            for top, dirs, files in walk(*args, **kwargs):
                if top == str(s2):
                    walk_number -= 1
                    if walk_number == 0:
                        if listing_error == "directory-as-file":
                            dirs.remove("tests")
                            files.append("tests")
                        else:
                            files.append("vanished.txt")  # lstat fails after the listing
                yield top, dirs, files

        monkeypatch.setattr(os, "walk", uncertain_walk)

    if listing_error:
        with pytest.raises(draft_change._DirectoryEnumerationError) as error:
            draft_change.draft_change(**params)
        assert list(changes_vol.iterdir()) == []
        for folder, files in ((s1, f1), (s2, f2), (s3, f3)):
            assert {p.relative_to(folder).as_posix(): p.read_bytes() for p in folder.rglob("*") if p.is_file()} == files
        assert str(s2) not in str(error.value) and "private storage detail" not in str(error.value)

    res = draft_change.draft_change(**params)
    assert res["ok"] is True
    assert res["source"] == "uploaded_task_batch"
    assert res["task_count"] == 3
    assert res["solvability_checked"] is True
    assert res["proof_status"] == "proven"
    assert [t["task_slug"] for t in res["tasks"]] == ["batch-alpha", "batch-beta", "batch-gamma"]

    # Exactly ONE change folder written containing all 3 tasks + suite + profile
    change_dirs = [p.name for p in changes_vol.iterdir()]
    assert change_dirs == ["batch-adopt-3-tasks"]
    files_dir = changes_vol / "batch-adopt-3-tasks" / "files"
    for slug in ("batch-alpha", "batch-beta", "batch-gamma"):
        toml_p = files_dir / "evals" / "harbor" / "tasks" / "custom" / slug / "task.toml"
        assert toml_p.is_file()
        assert 'proof_status = "proven"' in toml_p.read_text(encoding="utf-8")

    suite_doc = yaml.safe_load((files_dir / "evals" / "harbor" / "envs" / ENV / "suites" / "batch-suite.yaml").read_text(encoding="utf-8"))
    assert [t["path"] for t in suite_doc["tasks"]] == [
        "tasks/custom/batch-alpha",
        "tasks/custom/batch-beta",
        "tasks/custom/batch-gamma",
    ]
    prof_doc = yaml.safe_load((files_dir / "evals" / "harbor" / "envs" / ENV / "suites" / "batch-suite.profile.yaml").read_text(encoding="utf-8"))
    assert prof_doc["work_types"]["sql"]["tasks"] == ["custom/batch-alpha"]
    assert prof_doc["work_types"]["feature"]["tasks"] == ["custom/batch-beta"]
    assert prof_doc["work_types"]["ops"]["tasks"] == ["custom/batch-gamma"]

    # All 3 staged directories cleaned up from upload_inbox
    assert not s1.exists() and not s2.exists() and not s3.exists()


def test_batch_import_task_is_all_or_nothing_on_item_failure_and_tampering(tmp_path):
    """If ANY item in a batch fails proof verification, manifest digest check, or staged file tamper,
    ZERO change folder is written; ONLY folders that failed a security bound are deleted while
    clean / non-tampered staged folders are preserved for retry without re-uploading."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "benchmark_sessions"
    inbox_vol = tmp_path / "upload_inbox"
    for d in (releases_vol, inputs_vol, changes_vol, sessions_vol, inbox_vol):
        d.mkdir(parents=True)

    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)

    # Case 1: Item 2 has a tampered staged file vs its proof's files_manifest (using manifest_digest)
    f1 = _standard_task_files("custom/atom-1")
    f2 = _standard_task_files("custom/atom-2")
    s1, uh, sid1, m1 = _stage_task(inbox_vol, tag="atom-1", files=f1)
    s2, _, sid2, m2 = _stage_task(inbox_vol, tag="atom-2", files=f2)
    _write_passed_proof_report(sessions_vol, "proof-atom-1", m1)
    _write_passed_proof_report(sessions_vol, "proof-atom-2", m2)
    # Tamper staged file in s2 AFTER proof
    (s2 / "instruction.md").write_text("tampered after proof\n", encoding="utf-8")

    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="batch-atom-fail-1",
            base_release=base_release,
            installed_digest=installed_digest,
            note="Should fail atomically",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "tasks": [
                    {"staging_id": sid1, "task_repo": "custom", "task_slug": "atom-1", "files_manifest": m1, "proof_id": "proof-atom-1", "suite_name": "s1", "work_type": "feature"},
                    {"staging_id": sid2, "task_repo": "custom", "task_slug": "atom-2", "manifest_digest": draft_change._canonical_manifest_digest(m2), "proof_id": "proof-atom-2", "suite_name": "s1", "work_type": "feature"},
                ],
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            staging_volume=inbox_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert list(changes_vol.iterdir()) == []
    assert s1.exists() and not s2.exists()  # clean s1 preserved; tampered s2 deleted

    # Case 2: Item 2 has a failed proof status -> zero change folder written
    s3, _, sid3, m3 = _stage_task(inbox_vol, tag="atom-3", files=f1)
    s4, _, sid4, m4 = _stage_task(inbox_vol, tag="atom-4", files=f2)
    _write_passed_proof_report(sessions_vol, "proof-atom-3", m3)
    bad_pdir = sessions_vol / "_uploaded_proofs" / "proof-atom-4-bad"
    bad_pdir.mkdir(parents=True, exist_ok=True)
    (bad_pdir / "report.json").write_text(
        json.dumps({"proof_id": "proof-atom-4-bad", "source": "uploaded_task", "status": "failed_proof", "static_issues": [], "lint_errors": [], "files_manifest": m4, "proof": {"passed": False, "errors": ["weak passed"]}}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="proof status='failed_proof'"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="batch-atom-fail-2",
            base_release=base_release,
            installed_digest=installed_digest,
            note="Should fail atomically on failed proof",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "tasks": [
                    {"staging_id": sid3, "task_repo": "custom", "task_slug": "atom-3", "files_manifest": m3, "proof_id": "proof-atom-3", "suite_name": "s1", "work_type": "feature"},
                    {"staging_id": sid4, "task_repo": "custom", "task_slug": "atom-4", "manifest_digest": draft_change._canonical_manifest_digest(m4), "proof_id": "proof-atom-4-bad", "suite_name": "s1", "work_type": "feature"},
                ],
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            staging_volume=inbox_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert list(changes_vol.iterdir()) == []
    assert s3.exists() and s4.exists()  # non-tamper proof failure preserves all staged folders

    # Case 3: manifest_digest mismatch vs proof's report.json -> refused + tampered folder deleted!
    s5, _, sid5, m5 = _stage_task(inbox_vol, tag="atom-5", files=f1)
    _write_passed_proof_report(sessions_vol, "proof-atom-5", m5)
    with pytest.raises(ValueError, match="files_manifest digest mismatch"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="batch-atom-fail-3",
            base_release=base_release,
            installed_digest=installed_digest,
            note="Bad manifest_digest",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "tasks": [
                    {"staging_id": sid5, "task_repo": "custom", "task_slug": "atom-5", "manifest_digest": "0" * 64, "proof_id": "proof-atom-5"},
                ],
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            staging_volume=inbox_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert list(changes_vol.iterdir()) == []
    assert not s5.exists()


def test_batch_selective_staged_retention_and_retry_without_reupload(tmp_path):
    """Non-tamper failures (scan, exists, suite) keep all staged folders; per-folder security-bound
    failures (symlink, binary, oversize, manifest_digest mismatch) delete ONLY the offending folder
    while preserving sibling clean folders so the author can retry without re-uploading."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    sessions_vol = tmp_path / "benchmark_sessions"
    inbox_vol = tmp_path / "upload_inbox"
    for d in (releases_vol, inputs_vol, changes_vol, sessions_vol, inbox_vol):
        d.mkdir(parents=True)

    base_release = _make_release_zip(releases_vol)
    existing_files = _standard_task_files("custom/already-here")
    installed_digest = _make_installed_inputs(
        inputs_vol,
        extra_files={f"evals/harbor/tasks/custom/already-here/{k}": v for k, v in existing_files.items()},
    )

    f_clean1 = _standard_task_files("custom/keep-1")
    f_clean3 = _standard_task_files("custom/keep-3")
    s1, uh, sid1, m1 = _stage_task(inbox_vol, tag="keep-1", files=f_clean1)
    s3, _, sid3, m3 = _stage_task(inbox_vol, tag="keep-3", files=f_clean3)
    _write_passed_proof_report(sessions_vol, "proof-keep-1", m1)
    _write_passed_proof_report(sessions_vol, "proof-keep-3", m3)

    # 1. Non-tamper: item 2 already exists without overwrite_task -> BOTH s1 and s_exist KEPT
    s_exist, _, sid_exist, m_exist = _stage_task(inbox_vol, tag="exist-2", files=existing_files)
    _write_passed_proof_report(sessions_vol, "proof-exist-2", m_exist)
    with pytest.raises(ValueError, match="overwrite_task=true"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="batch-keep-exist",
            base_release=base_release,
            installed_digest=installed_digest,
            note="exists failure",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "tasks": [
                    {"staging_id": sid1, "task_repo": "custom", "task_slug": "keep-1", "files_manifest": m1, "proof_id": "proof-keep-1", "suite_name": "s1", "work_type": "feature"},
                    {"staging_id": sid_exist, "task_repo": "custom", "task_slug": "already-here", "files_manifest": m_exist, "proof_id": "proof-exist-2", "suite_name": "s1", "work_type": "feature"},
                ],
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            staging_volume=inbox_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert list(changes_vol.iterdir()) == []
    assert s1.exists() and s_exist.exists()

    # 2. Security bound (symlink) on middle item in 3-item batch -> ONLY s_sym deleted; s1 and s3 KEPT
    s_sym, _, sid_sym, m_sym = _stage_task(inbox_vol, tag="sym-2", files=_standard_task_files("custom/sym-mid"))
    (s_sym / "escape_link").symlink_to(s_sym / "instruction.md")
    with pytest.raises(ValueError, match="symlink"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="batch-sym-mid",
            base_release=base_release,
            installed_digest=installed_digest,
            note="symlink failure",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "tasks": [
                    {"staging_id": sid1, "task_repo": "custom", "task_slug": "keep-1", "files_manifest": m1, "proof_id": "proof-keep-1", "suite_name": "s1", "work_type": "feature"},
                    {"staging_id": sid_sym, "task_repo": "custom", "task_slug": "sym-mid", "files_manifest": m_sym, "suite_name": "s1", "work_type": "feature"},
                    {"staging_id": sid3, "task_repo": "custom", "task_slug": "keep-3", "files_manifest": m3, "proof_id": "proof-keep-3", "suite_name": "s1", "work_type": "feature"},
                ],
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            staging_volume=inbox_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert list(changes_vol.iterdir()) == []
    assert s1.exists() and not s_sym.exists() and s3.exists()

    # 3. Security bound (binary file) on item 2 -> ONLY s_bin deleted; s1 KEPT
    bin_files = {**_standard_task_files("custom/bin-mid"), "environment/blob.bin": b"\x89PNG\r\n\x1a\n\x00\xff"}
    s_bin, _, sid_bin, m_bin = _stage_task(inbox_vol, tag="bin-2", files=bin_files)
    with pytest.raises(ValueError, match="must be valid UTF-8 text"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="batch-bin-mid",
            base_release=base_release,
            installed_digest=installed_digest,
            note="binary failure",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "tasks": [
                    {"staging_id": sid1, "task_repo": "custom", "task_slug": "keep-1", "files_manifest": m1, "proof_id": "proof-keep-1", "suite_name": "s1", "work_type": "feature"},
                    {"staging_id": sid_bin, "task_repo": "custom", "task_slug": "bin-mid", "files_manifest": m_bin, "suite_name": "s1", "work_type": "feature"},
                ],
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            staging_volume=inbox_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert list(changes_vol.iterdir()) == []
    assert s1.exists() and not s_bin.exists()

    # 4. Security bound (manifest_digest mismatch) on item 2 -> ONLY s_dig deleted; s1 KEPT
    s_dig, _, sid_dig, m_dig = _stage_task(inbox_vol, tag="dig-2", files=_standard_task_files("custom/dig-mid"))
    _write_passed_proof_report(sessions_vol, "proof-dig-2", m_dig)
    with pytest.raises(ValueError, match="files_manifest digest mismatch"):
        draft_change.draft_change(
            action="draft_benchmark_task",
            env=ENV,
            change_id="batch-dig-mid",
            base_release=base_release,
            installed_digest=installed_digest,
            note="digest mismatch",
            by=ACTOR,
            edits_json=json.dumps({
                "mode": "import_task",
                "staging_user_hash": uh,
                "tasks": [
                    {"staging_id": sid1, "task_repo": "custom", "task_slug": "keep-1", "files_manifest": m1, "proof_id": "proof-keep-1", "suite_name": "s1", "work_type": "feature"},
                    {"staging_id": sid_dig, "task_repo": "custom", "task_slug": "dig-mid", "manifest_digest": "0" * 64, "proof_id": "proof-dig-2", "suite_name": "s1", "work_type": "feature"},
                ],
            }),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
            sessions_volume=sessions_vol,
            staging_volume=inbox_vol,
            code_dir=str(HARBOR_ROOT),
        )
    assert list(changes_vol.iterdir()) == []
    assert s1.exists() and not s_dig.exists()

    # 5. Immediate retry with the preserved clean staged folders (s1 + s3) SUCCEEDS and deletes both!
    res = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="batch-retry-ok",
        base_release=base_release,
        installed_digest=installed_digest,
        note="Retry preserved folders",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "import_task",
            "staging_user_hash": uh,
            "tasks": [
                {"staging_id": sid1, "task_repo": "custom", "task_slug": "keep-1", "files_manifest": m1, "proof_id": "proof-keep-1", "suite_name": "s1", "work_type": "feature"},
                {"staging_id": sid3, "task_repo": "custom", "task_slug": "keep-3", "files_manifest": m3, "proof_id": "proof-keep-3", "suite_name": "s1", "work_type": "feature"},
            ],
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
        staging_volume=inbox_vol,
        code_dir=str(HARBOR_ROOT),
    )
    assert res["ok"] is True
    assert res["task_count"] == 2
    assert not s1.exists() and not s3.exists()


def test_batch_import_task_payload_validation_refusals():
    """Fail-closed validation on batch import_task payloads: bounds, mixing top-level keys, duplicates, manifest_digest rules."""
    uh = "0123456789abcdef"
    m = {"task.toml": "a" * 64}
    d = draft_change._canonical_manifest_digest(m)
    base_item = {"staging_id": "stg-" + "1" * 24, "task_repo": "custom", "task_slug": "t1", "files_manifest": m, "proof_id": "proof-1"}

    bad_payloads = [
        # Empty tasks list
        ({"mode": "import_task", "staging_user_hash": uh, "tasks": []}, "non-empty list"),
        # Too many tasks (> 25)
        ({"mode": "import_task", "staging_user_hash": uh, "tasks": [{**base_item, "staging_id": f"stg-{i:024x}", "task_slug": f"t{i}", "proof_id": f"proof-{i}"} for i in range(26)]}, "exceeds maximum of 25"),
        # Mixing single-task top-level key with tasks
        ({"mode": "import_task", "staging_user_hash": uh, "task_slug": "bad", "tasks": [base_item]}, "unknown keys"),
        # Duplicate (task_repo, task_slug)
        ({"mode": "import_task", "staging_user_hash": uh, "tasks": [base_item, {**base_item, "staging_id": "stg-" + "2" * 24, "proof_id": "proof-2"}]}, "duplicate task target"),
        # Duplicate staging_id
        ({"mode": "import_task", "staging_user_hash": uh, "tasks": [base_item, {**base_item, "task_slug": "t2", "proof_id": "proof-2"}]}, "duplicate staging_id"),
        # Duplicate proof_id
        ({"mode": "import_task", "staging_user_hash": uh, "tasks": [base_item, {**base_item, "staging_id": "stg-" + "2" * 24, "task_slug": "t2"}]}, "duplicate proof_id"),
        # manifest_digest without proof_id
        ({"mode": "import_task", "staging_user_hash": uh, "tasks": [{"staging_id": "stg-" + "1" * 24, "task_repo": "custom", "task_slug": "t1", "manifest_digest": d}]}, "requires proof_id"),
        # manifest_digest disagrees with inline files_manifest
        ({"mode": "import_task", "staging_user_hash": uh, "tasks": [{**base_item, "manifest_digest": "f" * 64}]}, "does not match files_manifest"),
        # Missing staging_user_hash at both top level and item
        ({"mode": "import_task", "tasks": [base_item]}, "missing required key 'staging_user_hash'"),
    ]
    for payload, match_str in bad_payloads:
        with pytest.raises(ValueError, match=match_str):
            draft_change._parse_draft_benchmark_task_payload(json.dumps(payload))


def test_proof_receipt_emitted_on_proven_import_cleaned_on_unproven_overwrite_and_remove(tmp_path: Path) -> None:
    """BUG-3: proven import writes envs/<env>/proofs/<repo>/<slug>.json bound to finalized Harbor Task.checksum;
    unproven overwrite and remove_task delete the receipt so stale proof never lingers."""
    from harbor.models.task.task import Task

    releases_vol, inputs_vol, changes_vol, sessions_vol = (tmp_path / n for n in ("releases", "inputs", "changes", "sessions"))
    for d in (inputs_vol, changes_vol, sessions_vol):
        d.mkdir()
    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed_inputs(inputs_vol)

    # 1. Proven import emits a valid metadata-only receipt bound to the finalized installed task_checksum.
    files = _standard_task_files("custom/receipt-task")
    _, uh, sid, manifest = _stage_task(sessions_vol, tag="rcpt-1", files=files)
    _write_passed_proof_report(sessions_vol, "proof-rcpt-01", manifest)
    res = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="add-proven-receipt-1",
        base_release=base_release,
        installed_digest=installed_digest,
        note="Proven import with receipt",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "import_task",
            "staging_user_hash": uh,
            "staging_id": sid,
            "task_repo": "custom",
            "task_slug": "receipt-task",
            "files_manifest": manifest,
            "proof_id": "proof-rcpt-01",
            "suite_name": "proven-suite",
            "work_type": "custom_work",
            "margin": 0.1,
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
        code_dir=str(HARBOR_ROOT),
    )
    assert res["ok"] is True
    ch_files = changes_vol / "add-proven-receipt-1" / "files"
    task_dir = ch_files / "evals" / "harbor" / "tasks" / "custom" / "receipt-task"
    receipt_file = ch_files / "evals" / "harbor" / "envs" / ENV / "proofs" / "custom" / "receipt-task.json"
    assert receipt_file.is_file()

    receipt = json.loads(receipt_file.read_text(encoding="utf-8"))
    harbor_checksum = Task(task_dir).checksum
    assert draft_change.compute_harbor_task_checksum(task_dir) == harbor_checksum
    assert receipt["schema_version"] == 1
    assert receipt["task_repo"] == "custom"
    assert receipt["task_slug"] == "receipt-task"
    assert receipt["task_checksum"] == harbor_checksum
    assert receipt["proof_id"] == "proof-rcpt-01"
    assert receipt["oracle_passed"] is True
    assert receipt["nop_failed"] is True

    # 2. Overwriting that installed task WITHOUT proof_id deletes the old receipt.
    installed_extra: dict[str, bytes] = {
        f"evals/harbor/tasks/custom/receipt-task/{p.relative_to(task_dir).as_posix()}": p.read_bytes()
        for p in sorted(task_dir.rglob("*"))
        if p.is_file()
    }
    installed_extra[f"evals/harbor/envs/{ENV}/proofs/custom/receipt-task.json"] = receipt_file.read_bytes()
    digest_with_rcpt = _make_installed_inputs(inputs_vol, extra_files=installed_extra)

    updated = {**files, "instruction.md": b"Edited without re-proving.\n"}
    _, uh2, sid2, manifest2 = _stage_task(sessions_vol, tag="rcpt-2", files=updated)
    res_ow = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="overwrite-unproven-1",
        base_release=base_release,
        installed_digest=digest_with_rcpt,
        note="Unproven overwrite",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "import_task",
            "staging_user_hash": uh2,
            "staging_id": sid2,
            "task_repo": "custom",
            "task_slug": "receipt-task",
            "files_manifest": manifest2,
            "overwrite_task": True,
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        sessions_volume=sessions_vol,
        code_dir=str(HARBOR_ROOT),
    )
    assert res_ow["ok"] is True
    ow_change = json.loads((changes_vol / "overwrite-unproven-1" / "change.json").read_text(encoding="utf-8"))
    deleted_paths = {f["path"] for f in ow_change["files"] if f["op"] == "delete"}
    assert f"evals/harbor/envs/{ENV}/proofs/custom/receipt-task.json" in deleted_paths

    # 3. remove_task also deletes the receipt.
    res_rm = draft_change.draft_change(
        action="draft_benchmark_task",
        env=ENV,
        change_id="remove-with-receipt-1",
        base_release=base_release,
        installed_digest=digest_with_rcpt,
        note="Remove task and receipt",
        by=ACTOR,
        edits_json=json.dumps({
            "mode": "remove_task",
            "task_repo": "custom",
            "task_slug": "receipt-task",
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
        code_dir=str(HARBOR_ROOT),
    )
    assert res_rm["ok"] is True
    rm_change = json.loads((changes_vol / "remove-with-receipt-1" / "change.json").read_text(encoding="utf-8"))
    rm_deleted = {f["path"] for f in rm_change["files"] if f["op"] == "delete"}
    assert f"evals/harbor/envs/{ENV}/proofs/custom/receipt-task.json" in rm_deleted

