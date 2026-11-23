"""harbor_job's and results.py's small helpers, which every arm uses: the copy to the volume, the component merge, the run's skills
and Harbor build."""

import json

import pytest

import harbor_job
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
    with pytest.raises(FileExistsError):
        harbor_job.copy_out(src, dest)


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
