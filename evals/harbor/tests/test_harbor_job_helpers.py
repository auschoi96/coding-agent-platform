"""harbor_job's and results.py's small helpers, which every arm uses: the copy to the volume, the component merge, the run's skills
and Harbor build."""

import json
import os
import tarfile
from types import SimpleNamespace

import pytest

import harbor_job
from cap_harbor.arms import Arm
from cap_harbor.results import harbor_build, run_skills
from conftest import REPO


def test_copy_out_copies_every_file_and_refuses_an_existing_destination(tmp_path):
    src = tmp_path / "run"
    for rel in ("job/t__1/result.json", "job/t__1/agent/trajectory.json", "job/lock.json", "excluded/t__2/result.json", "harbor.log"):
        (src / rel).parent.mkdir(parents=True, exist_ok=True)
        (src / rel).write_text(rel)
    dest = tmp_path / "volume" / "job-1"
    assert harbor_job.copy_out(src, dest, workers=4) == 5
    assert sorted(str(p.relative_to(dest)) for p in dest.rglob("*") if p.is_file()) == sorted(
        str(p.relative_to(src)) for p in src.rglob("*") if p.is_file())
    assert (dest / "job" / "t__1" / "agent" / "trajectory.json").read_text() == "job/t__1/agent/trajectory.json"
    # Trials without an artifacts/ directory must stay completely unchanged (no artifacts.tar.gz created).
    assert not list(dest.rglob("artifacts.tar.gz"))
    with pytest.raises(FileExistsError):
        harbor_job.copy_out(src, dest)


def test_copy_out_packs_trial_artifacts_into_tarball_without_copying_raw_tree(tmp_path):
    src = tmp_path / "run"
    for rel in (
        "job/t__1/result.json",
        "job/t__1/verifier/reward.json",
        "job/t__1/artifacts/manifest.json",
        "job/t__1/artifacts/app/main.py",
        "job/t__1/artifacts/app/.git/HEAD",
        "job/t__no_art/result.json",
        "excluded/t__excl/result.json",
        "excluded/t__excl/artifacts/app/old.py",
    ):
        (src / rel).parent.mkdir(parents=True, exist_ok=True)
        (src / rel).write_text(f"body:{rel}")

    dest = tmp_path / "volume" / "job-2"
    # 4 non-artifact files + 2 artifacts.tar.gz archives = 6 files copied to the volume.
    assert harbor_job.copy_out(src, dest, workers=4) == 6
    assert sorted(str(p.relative_to(dest)) for p in dest.rglob("*") if p.is_file()) == sorted([
        "job/t__1/result.json",
        "job/t__1/verifier/reward.json",
        "job/t__1/artifacts.tar.gz",
        "job/t__no_art/result.json",
        "excluded/t__excl/result.json",
        "excluded/t__excl/artifacts.tar.gz",
    ])
    # Raw artifacts/ directories must never reach the volume.
    assert not (dest / "job" / "t__1" / "artifacts").exists()
    assert not (dest / "excluded" / "t__excl" / "artifacts").exists()
    assert not (dest / "job" / "t__no_art" / "artifacts.tar.gz").exists()

    with tarfile.open(dest / "job" / "t__1" / "artifacts.tar.gz", "r:gz") as tar:
        files_in_tar = {m.name: tar.extractfile(m).read().decode() for m in tar.getmembers() if m.isfile()}
        assert files_in_tar == {
            "artifacts/manifest.json": "body:job/t__1/artifacts/manifest.json",
            "artifacts/app/main.py": "body:job/t__1/artifacts/app/main.py",
            "artifacts/app/.git/HEAD": "body:job/t__1/artifacts/app/.git/HEAD",
        }
    with tarfile.open(dest / "excluded" / "t__excl" / "artifacts.tar.gz", "r:gz") as tar:
        files_in_tar = {m.name: tar.extractfile(m).read().decode() for m in tar.getmembers() if m.isfile()}
        assert files_in_tar == {"artifacts/app/old.py": "body:excluded/t__excl/artifacts/app/old.py"}


def test_copy_out_never_follows_symlinks_when_packing_artifacts(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    secret_file = outside / "host_secret.txt"
    secret_file.write_text("do-not-follow")
    outside_dir = outside / "linked_dir"
    outside_dir.mkdir()
    (outside_dir / "nested.txt").write_text("nested-secret")

    src = tmp_path / "run"
    art = src / "job" / "t__1" / "artifacts"
    (art / "app").mkdir(parents=True)
    (art / "app" / "ok.py").write_text("ok")
    os.symlink(secret_file, art / "app" / "file_link.txt")
    os.symlink(outside_dir, art / "app" / "dir_link")
    os.mkfifo(art / "app" / "named_pipe")
    (src / "job" / "t__1" / "result.json").write_text("{}")
    # Non-artifacts symlinks inside a trial must also never be followed.
    (src / "job" / "t__1" / "agent").mkdir(parents=True)
    os.symlink(secret_file, src / "job" / "t__1" / "agent" / "sym.txt")
    os.symlink(outside_dir, src / "job" / "t__1" / "agent" / "sym_dir")
    # A symlinked trial-level artifacts/ directory must neither be packed nor followed into the volume.
    (src / "job" / "t__symart").mkdir(parents=True)
    (src / "job" / "t__symart" / "result.json").write_text("{}")
    os.symlink(outside_dir, src / "job" / "t__symart" / "artifacts")
    # A symlinked <trial> directory containing a real artifacts/ dir must never be traversed.
    outside_trial = outside / "real_trial"
    (outside_trial / "artifacts" / "sub").mkdir(parents=True)
    (outside_trial / "artifacts" / "sub" / "escape.txt").write_text("escape")
    os.symlink(outside_trial, src / "job" / "t__symtrial")

    dest = tmp_path / "volume" / "job-sym"
    assert harbor_job.copy_out(src, dest, workers=2) == 3
    assert not (dest / "job" / "t__symart" / "artifacts").exists()
    assert not (dest / "job" / "t__symart" / "artifacts.tar.gz").exists()
    assert not (dest / "job" / "t__symtrial").exists()
    assert not (dest / "job" / "t__1" / "agent" / "sym.txt").exists()
    assert not (dest / "job" / "t__1" / "agent" / "sym_dir").exists()
    with tarfile.open(dest / "job" / "t__1" / "artifacts.tar.gz", "r:gz") as tar:
        members = tar.getmembers()
        assert all(m.isfile() or m.isdir() for m in members)
        assert not any(m.issym() or m.islnk() or m.isfifo() for m in members)
        file_names = sorted(m.name for m in members if m.isfile())
        assert file_names == ["artifacts/app/ok.py"]

    # Calling _pack_artifacts_dir directly on a symlinked directory must refuse rather than traverse its subdirs.
    sym_top = tmp_path / "sym_top"
    os.symlink(outside_trial / "artifacts", sym_top)
    with pytest.raises(ValueError, match="not a real directory"):
        harbor_job._pack_artifacts_dir(sym_top, tmp_path / "should_not_exist.tar.gz")


def test_copy_out_handles_empty_artifacts_nested_artifacts_and_tar_collision(tmp_path):
    src = tmp_path / "run"
    (src / "job" / "t__empty" / "artifacts").mkdir(parents=True)
    (src / "job" / "t__empty" / "result.json").write_text("{}")
    (src / "job" / "t__nested" / "artifacts" / "app" / "artifacts").mkdir(parents=True)
    (src / "job" / "t__nested" / "artifacts" / "app" / "artifacts" / "data.txt").write_text("nested")
    (src / "job" / "t__nested" / "result.json").write_text("{}")

    dest = tmp_path / "volume" / "job-edge"
    assert harbor_job.copy_out(src, dest, workers=2) == 4
    with tarfile.open(dest / "job" / "t__empty" / "artifacts.tar.gz", "r:gz") as tar:
        assert [m.name for m in tar.getmembers()] == ["artifacts"]
    with tarfile.open(dest / "job" / "t__nested" / "artifacts.tar.gz", "r:gz") as tar:
        assert tar.extractfile("artifacts/app/artifacts/data.txt").read() == b"nested"

    # Pre-existing artifacts.tar.gz beside artifacts/ is refused before writing to avoid concurrent overwrite.
    (src / "job" / "t__empty" / "artifacts.tar.gz").write_bytes(b"existing")
    with pytest.raises(FileExistsError):
        harbor_job.copy_out(src, tmp_path / "volume" / "job-collision", workers=2)


def test_run_arm_scrubs_artifacts_before_packing_tarball(tmp_path, monkeypatch):
    """Credentials inside <trial>/artifacts/ must be scrubbed BEFORE copy_out packs artifacts.tar.gz."""
    secret = "dapi_super_secret_token_value_12345"
    local_out = tmp_path / "local"
    volume = tmp_path / "volume"
    volume.mkdir()

    def fake_run(cmd, env=None, cwd=None, stdout=None, **_):
        trial = local_out / "2026-11-28__00-00-00" / "t__1"
        (trial / "artifacts" / "app").mkdir(parents=True)
        (trial / "artifacts" / "app" / "leaked.txt").write_text(f"token={secret}\n")
        (trial / "result.json").write_text("{}")
        (local_out / "2026-11-28__00-00-00" / "config.json").write_text("{}")
        (local_out / "2026-11-28__00-00-00" / "result.json").write_text("{}")
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(harbor_job.subprocess, "run", fake_run)
    plan = harbor_job.ArmPlan(
        arm=Arm(name="current", run_id="job-scrub-order", model="m", skills=(), mcp_servers=(), variant=""),
        local_out=local_out,
        cmd=["harbor", "run"],
        settings_dirs=[],
        agent_kwargs=[],
        skill_dirs=[],
        mcp=[],
        copy_workers=2,
    )
    args = SimpleNamespace(code_dir=str(tmp_path), rerun_excluded=False, volume=str(volume))

    # Track call order directly as well as verifying tarball contents.
    events: list[str] = []
    orig_scrub = harbor_job.scrub
    orig_copy_out = harbor_job.copy_out

    def tracked_scrub(*a, **k):
        events.append("scrub")
        return orig_scrub(*a, **k)

    def tracked_copy_out(*a, **k):
        events.append("copy_out")
        return orig_copy_out(*a, **k)

    monkeypatch.setattr(harbor_job, "scrub", tracked_scrub)
    monkeypatch.setattr(harbor_job, "copy_out", tracked_copy_out)

    outcome = harbor_job.run_arm(plan, args, {}, (secret,), lambda _p: [])
    assert outcome.returncode == 0
    assert events == ["scrub", "copy_out"]

    tar_path = volume / "job-scrub-order" / "2026-11-28__00-00-00" / "t__1" / "artifacts.tar.gz"
    assert tar_path.is_file()
    assert not (tar_path.parent / "artifacts").exists()
    # Raw secret must not appear in the compressed tarball OR its extracted contents.
    assert secret.encode() not in tar_path.read_bytes()
    with tarfile.open(tar_path, "r:gz") as tar:
        content = tar.extractfile("artifacts/app/leaked.txt").read().decode()
        assert secret not in content
        assert content == "token=<redacted>\n"


def test_with_candidates_replaces_the_shipped_version_of_a_candidate():
    shipped = ["skills/release-notes/v1", "skills/other/v3"]
    key = lambda s: s.split("/")[1]  # noqa: E731
    assert harbor_job.with_candidates(shipped, ["skills/release-notes/v2", "skills/release-notes/v2"], key) == [
        "skills/other/v3", "skills/release-notes/v2"]
    assert harbor_job.with_candidates(shipped, [], key) == shipped


def test_skill_names_are_the_folders_with_a_skill_file():
    assert harbor_job.skill_names(REPO / "skills" / "release-notes" / "v2") == ("release-notes",)


def test_run_skills_and_harbor_build_read_the_job_lock(tmp_path):
    job = tmp_path / "run" / "2026-01-01__00-00-00"
    job.mkdir(parents=True)
    (job / "lock.json").write_text(json.dumps({"harbor": {"version": "0.26.0", "git_commit_hash": "3cb62739"},
                                               "trials": [{"skills": [{"name": "s", "digest": "d1"}]}, {"skills": []}, {}]}))
    assert run_skills(tmp_path / "run") == ["s@d1"]
    assert harbor_build(tmp_path / "run") == {"harbor_version": "0.26.0", "harbor_commit": "3cb62739"}
    assert harbor_build(tmp_path) == {} and run_skills(tmp_path) == []
