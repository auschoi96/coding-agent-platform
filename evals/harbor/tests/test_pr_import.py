"""RED -> GREEN tests for Studio P2-1 Harbor merged-PR importer (`cap_harbor.pr_import`)."""

from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import pytest

from cap_harbor.pr_import import (
    G6BlockedError,
    PrImportError,
    VolumeMissingError,
    build_from_pr_task,
    evaluate_pr_proof,
    load_g6_denylist,
    strip_post_base_git_history,
)


def _git(cwd: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", "-c", "core.hooksPath=/dev/null", *args],
        cwd=cwd,
        check=True,
        capture_output=True,
        text=True,
    )
    return res.stdout.strip()


def _make_two_commit_repo(repo: Path, *, extra_base_files: dict[str, str] | None = None) -> tuple[str, str]:
    repo.mkdir(parents=True, exist_ok=True)
    _git(repo, "init", "-q")
    _git(repo, "config", "user.name", "dev")
    _git(repo, "config", "user.email", "dev@example.invalid")
    (repo / "app.py").write_text("def add(a, b):\n    return a - b\n", encoding="utf-8")
    for rel, content in (extra_base_files or {}).items():
        p = repo / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "base commit")
    base_sha = _git(repo, "rev-parse", "HEAD")

    (repo / "app.py").write_text("def add(a, b):\n    return a + b\n", encoding="utf-8")
    (repo / "secret_future_note.txt").write_text("POST_BASE_SOLUTION_LEAK\n", encoding="utf-8")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "merged fix commit")
    head_sha = _git(repo, "rev-parse", "HEAD")
    return base_sha, head_sha


def _write_pr_bundle(
    bundle_dir: Path,
    *,
    base_sha: str,
    head_sha: str,
    pr_number: object = 7,
    test_command: str = "pytest tests/test_add.py",
    solution_patch: str | None = None,
    tests_patch: str | None = None,
) -> None:
    bundle_dir.mkdir(parents=True, exist_ok=True)
    (bundle_dir / "pr_meta.json").write_text(
        json.dumps(
            {
                "repo": "demo-calc",
                "pr_number": pr_number,
                "base_sha": base_sha,
                "head_sha": head_sha,
                "title": "Fix addition operator",
                "test_command": test_command,
            }
        ),
        encoding="utf-8",
    )
    (bundle_dir / "solution.patch").write_text(
        solution_patch
        if solution_patch is not None
        else (
            "diff --git a/app.py b/app.py\n"
            "--- a/app.py\n"
            "+++ b/app.py\n"
            "@@ -1,2 +1,2 @@\n"
            " def add(a, b):\n"
            "-    return a - b\n"
            "+    return a + b\n"
        ),
        encoding="utf-8",
    )
    (bundle_dir / "tests.patch").write_text(
        tests_patch
        if tests_patch is not None
        else (
            "diff --git a/tests/test_add.py b/tests/test_add.py\n"
            "new file mode 100644\n"
            "--- /dev/null\n"
            "+++ b/tests/test_add.py\n"
            "@@ -0,0 +1,5 @@\n"
            "+from app import add\n"
            "+\n"
            "+\n"
            "+def test_add_positive():\n"
            "+    assert add(2, 3) == 5\n"
        ),
        encoding="utf-8",
    )


def _gnu_compat_bin(tmp_path: Path) -> str:
    """Ensure GNU-compatible `stat -c %s` and `sha256sum --quiet -c` exist on PATH on macOS."""
    check = subprocess.run(["stat", "--version"], capture_output=True, text=True)
    if check.returncode == 0 and "GNU" in check.stdout:
        return f"{Path(sys.executable).parent}:/usr/bin:/bin"
    shim_dir = tmp_path / "gnu_compat_bin"
    shim_dir.mkdir(exist_ok=True)
    stat_shim = shim_dir / "stat"
    stat_shim.write_text(
        "#!/bin/bash\n"
        'if [ "$1" = "-c" ] && [ "$2" = "%s" ]; then\n'
        '  exec /usr/bin/stat -f %z "$3"\n'
        "fi\n"
        'exec /usr/bin/stat "$@"\n',
        encoding="utf-8",
    )
    os.chmod(stat_shim, 0o755)
    sha_shim = shim_dir / "sha256sum"
    sha_shim.write_text(
        "#!/bin/bash\n"
        'args=()\n'
        'for a in "$@"; do\n'
        '  if [ "$a" = "--quiet" ]; then continue; fi\n'
        '  args+=("$a")\n'
        "done\n"
        'exec /usr/bin/shasum -a 256 "${args[@]}"\n',
        encoding="utf-8",
    )
    os.chmod(sha_shim, 0o755)
    return f"{shim_dir}:{Path(sys.executable).parent}:/usr/bin:/bin"


def test_strip_post_base_git_history_removes_future_commits_and_files(tmp_path: Path) -> None:
    repo = tmp_path / "src_repo"
    base_sha, head_sha = _make_two_commit_repo(repo)

    stripped = tmp_path / "stripped"
    new_head = strip_post_base_git_history(repo, base_sha, stripped)
    assert new_head != head_sha
    assert _git(stripped, "rev-list", "--count", "HEAD") == "1"
    assert not (stripped / "secret_future_note.txt").exists()
    assert "return a - b" in (stripped / "app.py").read_text(encoding="utf-8")

    # Verify head_sha does not appear anywhere in git log / rev-list
    all_revs = _git(stripped, "rev-list", "--all")
    assert head_sha not in all_revs
    assert "merged fix commit" not in _git(stripped, "log", "--all")


def test_build_from_pr_task_blocks_pii_secrets_g6_and_base_snapshot_leaks(tmp_path: Path) -> None:
    repo = tmp_path / "src_repo"
    base_sha, head_sha = _make_two_commit_repo(repo)

    # 1. Missing Phase 0 volume root MUST fail closed (never return [])
    with pytest.raises(VolumeMissingError):
        load_g6_denylist(
            tmp_path / "missing_vol" / "scrub_denylist.txt",
            volume_root=tmp_path / "missing_vol",
        )

    # 2. Existing volume root with missing optional file returns []
    vol = tmp_path / "study_config"
    vol.mkdir()
    assert load_g6_denylist(vol / "scrub_denylist.txt", volume_root=vol) == []

    # 2b. Non-regular file (directory) and oversize denylist refused before read_bytes()
    dir_deny = vol / "dir_denylist.txt"
    dir_deny.mkdir()
    with pytest.raises(PrImportError):
        load_g6_denylist(dir_deny, volume_root=vol)
    big_deny = vol / "big_denylist.txt"
    big_deny.write_bytes(b"a\n" * 40000)
    with pytest.raises(PrImportError):
        load_g6_denylist(big_deny, volume_root=vol)

    # 3. Runtime denylist blocks matching term in patch
    (vol / "scrub_denylist.txt").write_text("# comment\nNorthwindHoldings\n", encoding="utf-8")
    denylist = load_g6_denylist(vol / "scrub_denylist.txt", volume_root=vol)
    assert denylist == ["NorthwindHoldings"]

    bad_bundle = tmp_path / "bad_bundle"
    _write_pr_bundle(
        bad_bundle,
        base_sha=base_sha,
        head_sha=head_sha,
        solution_patch="+CLIENT = 'NorthwindHoldings'\n",
    )
    with pytest.raises(G6BlockedError):
        build_from_pr_task(bad_bundle, tmp_path / "out_bad", denylist=denylist, repo_snapshot_dir=repo)

    # 4. Secret token blocked without echoing raw secret
    secret_bundle = tmp_path / "secret_bundle"
    _write_pr_bundle(
        secret_bundle,
        base_sha=base_sha,
        head_sha=head_sha,
        solution_patch="+TOKEN = 'dapiSecretLeak123456789'\n",
    )
    with pytest.raises(G6BlockedError) as exc_info:
        build_from_pr_task(secret_bundle, tmp_path / "out_secret", denylist=[], repo_snapshot_dir=repo)
    assert "dapiSecretLeak123456789" not in str(exc_info.value)

    # 5. Blocker 3: base_sha snapshot containing .env + dapi token MUST be blocked and never left on disk
    leaky_token = "dapi" + "000011112222"
    leaky_repo = tmp_path / "leaky_repo"
    leaky_base, leaky_head = _make_two_commit_repo(
        leaky_repo,
        extra_base_files={".env": f"DATABRICKS_TOKEN={leaky_token}\n"},
    )
    leaky_bundle = tmp_path / "leaky_bundle"
    _write_pr_bundle(leaky_bundle, base_sha=leaky_base, head_sha=leaky_head)
    leaky_out = tmp_path / "out_leaky"
    with pytest.raises(G6BlockedError) as leak_exc:
        build_from_pr_task(leaky_bundle, leaky_out, denylist=[], repo_snapshot_dir=leaky_repo)
    assert leaky_token not in str(leak_exc.value)
    assert not (leaky_out / "environment" / "snapshot" / ".env").exists()

    # 5b. base_sha snapshot containing a G6 denylist term in source code MUST also be blocked
    g6_repo = tmp_path / "g6_repo"
    g6_base, g6_head = _make_two_commit_repo(
        g6_repo,
        extra_base_files={"config.py": "CUSTOMER = 'NorthwindHoldings'\n"},
    )
    g6_bundle = tmp_path / "g6_bundle"
    _write_pr_bundle(g6_bundle, base_sha=g6_base, head_sha=g6_head)
    with pytest.raises(G6BlockedError):
        build_from_pr_task(g6_bundle, tmp_path / "out_g6", denylist=denylist, repo_snapshot_dir=g6_repo)


def test_blocks_shell_injection_heredoc_breakout_bool_pr_and_nan_proofs(tmp_path: Path) -> None:
    repo = tmp_path / "src_repo"
    base_sha, head_sha = _make_two_commit_repo(repo)

    # Blocker 2a: CAP_TESTS shell injection via $(...) or metacharacters or flags MUST fail closed
    marker = tmp_path / "pwned_marker"
    for bad_cmd in (
        f"pytest tests/test_add.py $(touch {marker})",
        "pytest tests/test_add.py; echo pwned",
        "pytest --override-ini=x=1 tests/test_add.py",
        "pytest ../outside/test_add.py",
        "pytest `id`",
    ):
        inj_bundle = tmp_path / "inj_bundle"
        _write_pr_bundle(inj_bundle, base_sha=base_sha, head_sha=head_sha, test_command=bad_cmd)
        with pytest.raises(PrImportError):
            build_from_pr_task(inj_bundle, tmp_path / "out_inj", denylist=[], repo_snapshot_dir=repo)
    assert not marker.exists()

    # Blocker 2b: solution.patch containing literal CAP_PR_PATCH_EOF MUST NOT use an unsafe heredoc
    eof_repo = tmp_path / "eof_repo"
    eof_base, eof_head = _make_two_commit_repo(eof_repo)
    eof_patch = (
        "diff --git a/app.py b/app.py\n"
        "--- a/app.py\n"
        "+++ b/app.py\n"
        "@@ -1,2 +1,3 @@\n"
        " def add(a, b):\n"
        "-    return a - b\n"
        "+    # CAP_PR_PATCH_EOF\n"
        "+    return a + b\n"
    )
    eof_bundle = tmp_path / "eof_bundle"
    _write_pr_bundle(eof_bundle, base_sha=eof_base, head_sha=eof_head, solution_patch=eof_patch)
    eof_out = tmp_path / "out_eof"
    build_from_pr_task(eof_bundle, eof_out, denylist=[], repo_snapshot_dir=eof_repo)
    assert (eof_out / "solution" / "solution.patch").is_file()
    assert "CAP_PR_PATCH_EOF" not in (eof_out / "solution" / "solve.sh").read_text(encoding="utf-8")

    # Blocker 4b: bool pr_number MUST be refused (isinstance(True, int) is True in Python)
    bool_bundle = tmp_path / "bool_bundle"
    _write_pr_bundle(bool_bundle, base_sha=base_sha, head_sha=head_sha, pr_number=True)
    with pytest.raises(PrImportError):
        build_from_pr_task(bool_bundle, tmp_path / "out_bool", denylist=[], repo_snapshot_dir=repo)

    # Packaging note: missing grader files in template_dir MUST fail closed naming template_dir
    empty_tpl = tmp_path / "empty_tpl"
    empty_tpl.mkdir()
    good_bundle = tmp_path / "good_bundle_pkg"
    _write_pr_bundle(good_bundle, base_sha=base_sha, head_sha=head_sha)
    with pytest.raises(PrImportError, match="template_dir"):
        build_from_pr_task(good_bundle, tmp_path / "out_pkg", template_dir=empty_tpl, repo_snapshot_dir=repo)

    # Blocker 4a: evaluate_pr_proof MUST fail closed on NaN, Inf, out-of-range, and bool
    assert evaluate_pr_proof(oracle_reward=float("nan"), nop_reward=0.0).passed is False
    assert evaluate_pr_proof(oracle_reward=1.0, nop_reward=float("nan")).passed is False
    assert evaluate_pr_proof(oracle_reward=1.0, nop_reward=0.0, weak_reward=float("nan")).passed is False
    assert evaluate_pr_proof(oracle_reward=float("inf"), nop_reward=0.0).passed is False
    assert evaluate_pr_proof(oracle_reward=1.0, nop_reward=-0.1).passed is False
    assert evaluate_pr_proof(oracle_reward=1.5, nop_reward=0.0).passed is False
    assert evaluate_pr_proof(oracle_reward=True, nop_reward=0.0).passed is False  # type: ignore[arg-type]


def test_end_to_end_real_verify_sh_scores_oracle_1_and_nop_0(tmp_path: Path) -> None:
    """Blocker 1: end-to-end execution of the generated task's real test.sh + verify.sh + solve.sh."""
    repo = tmp_path / "src_repo"
    base_sha, head_sha = _make_two_commit_repo(repo)
    bundle = tmp_path / "good_bundle"
    _write_pr_bundle(bundle, base_sha=base_sha, head_sha=head_sha)

    out_dir = tmp_path / "task_out"
    res = build_from_pr_task(bundle, out_dir, denylist=[], repo_snapshot_dir=repo)
    assert res.task_slug == "demo-calc-pr7"

    # Contract assertions: materialized hidden tests, expected_tests.json, 0755 scripts, safe CAP_TESTS
    assert (out_dir / "tests" / "hidden" / "tests" / "test_add.py").is_file()
    assert not (out_dir / "tests" / "hidden" / "tests.patch").exists()
    expected_doc = json.loads((out_dir / "tests" / "expected_tests.json").read_text(encoding="utf-8"))
    assert expected_doc["tests"] == ["tests/test_add.py::test_add_positive"]
    assert stat.S_IMODE((out_dir / "tests" / "test.sh").stat().st_mode) == 0o755
    assert stat.S_IMODE((out_dir / "tests" / "verify.sh").stat().st_mode) == 0o755
    assert stat.S_IMODE((out_dir / "solution" / "solve.sh").stat().st_mode) == 0o755
    test_sh_text = (out_dir / "tests" / "test.sh").read_text(encoding="utf-8")
    assert "CAP_TESTS=tests/test_add.py" in test_sh_text or "CAP_TESTS='tests/test_add.py'" in test_sh_text

    # Prepare synthetic sandbox layout (/app, /opt/cap-base + /opt/cap-base.sha256) and run REAL test.sh + verify.sh
    compat_path = _gnu_compat_bin(tmp_path)

    def _run_verifier(apply_oracle: bool, label: str) -> dict[str, int]:
        run_root = tmp_path / f"sandbox_{label}"
        app = run_root / "app"
        base = run_root / "cap-base"
        logs = run_root / "logs"
        logs.mkdir(parents=True)
        shutil.copytree(out_dir / "environment" / "snapshot", app)
        shutil.copytree(app, base)
        shutil.rmtree(base / ".git", ignore_errors=True)

        # Build base manifest matching the Dockerfile's sha256sum command
        manifest_proc = subprocess.run(
            "find . -path ./.git -prune -o -name __pycache__ -prune -o \\( -type f -o -type l \\) -print0"
            " | sort -z | xargs -0 sha256sum",
            shell=True,
            cwd=app,
            env={"PATH": compat_path, "LC_ALL": "C"},
            capture_output=True,
            text=True,
            check=True,
        )
        (run_root / "cap-base.sha256").write_text(manifest_proc.stdout, encoding="utf-8")

        if apply_oracle:
            solve_proc = subprocess.run(
                ["bash", str(out_dir / "solution" / "solve.sh")],
                env={"PATH": compat_path, "CAP_APP": str(app)},
                capture_output=True,
                text=True,
            )
            assert solve_proc.returncode == 0, solve_proc.stdout + solve_proc.stderr

        verify_proc = subprocess.run(
            ["bash", str(out_dir / "tests" / "test.sh")],
            env={
                "PATH": compat_path,
                "CAP_APP": str(app),
                "CAP_BASE": str(base),
                "CAP_HIDDEN": str(out_dir / "tests" / "hidden"),
                "CAP_LOGS": str(logs),
            },
            capture_output=True,
            text=True,
        )
        assert verify_proc.returncode == 0, verify_proc.stdout + verify_proc.stderr
        return json.loads((logs / "reward.json").read_text(encoding="utf-8"))

    assert _run_verifier(apply_oracle=False, label="nop") == {"reward": 0, "integrity": 1}
    assert _run_verifier(apply_oracle=True, label="oracle") == {"reward": 1, "integrity": 1}


def test_sweep_stale_staging_cleans_expired_pr_staging_and_keeps_fresh(tmp_path: Path) -> None:
    from datetime import datetime, timezone

    from cap_harbor.session_intake import sweep_stale_staging

    user_hash = "0123456789abcdef"
    stale_id = "stg-" + "a" * 24
    fresh_id = "stg-" + "b" * 24

    stale_dir = tmp_path / "_pr_staging" / user_hash / stale_id
    fresh_dir = tmp_path / "_pr_staging" / user_hash / fresh_id
    stale_dir.mkdir(parents=True)
    fresh_dir.mkdir(parents=True)
    stale_file = stale_dir / "solution.patch"
    fresh_file = fresh_dir / "solution.patch"
    stale_file.write_text("+x\n", encoding="utf-8")
    fresh_file.write_text("+y\n", encoding="utf-8")

    now_ts = 1_700_000_000.0
    os.utime(stale_file, (now_ts - 7200, now_ts - 7200))
    os.utime(fresh_file, (now_ts - 60, now_ts - 60))

    removed = sweep_stale_staging(tmp_path, max_age_hours=1, now=datetime.fromtimestamp(now_ts, tz=timezone.utc))
    assert f"_pr_staging/{user_hash}/{stale_id}" in removed
    assert not stale_dir.exists()
    assert fresh_dir.exists()

