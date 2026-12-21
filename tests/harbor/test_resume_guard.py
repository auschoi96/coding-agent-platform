"""Unit and integration tests for Harbor excluded-trial resume (`rerun_excluded`) guard (III-5)."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from cap_harbor import resume_guard
from cap_harbor.arms import Arm
import harbor_job


def _sample_arm_config(**overrides):
    cfg = {
        "agent": "claude-code",
        "agent_version": "2.1.312",
        "model": "anthropic/test_cat.cap_gateway.coding_default",
        "variant": "",
        "agent_kwargs": ["reasoning_effort=high"],
        "skills": "sha256:skill-digest-1",
        "mcp_servers": ["dbsql.json"],
        "settings": "sha256:settings-digest-1",
    }
    cfg.update(overrides)
    return cfg


def _sample_payload(**overrides):
    base = {
        "suite": "suites/smoke.yaml",
        "task_checksums": {"task-a": "sha256:aaa", "task-b": "sha256:bbb"},
        "arm_config": _sample_arm_config(),
        "skills": [{"path": "skills/alpha/v2", "sha256": "a" * 64}],
        "image_schema": "test_cat.cap_images",
        "kit_commit": "0" * 40,
        "shipped_components": "all",
        "attempts": 3,
    }
    base.update(overrides)
    return resume_guard.build_fingerprint_payload(**base)


def test_deterministic_canonical_fingerprint():
    p1 = resume_guard.build_fingerprint_payload(
        suite="suites/smoke.yaml",
        task_checksums={"task-b": "bbb", "task-a": "aaa"},
        arm_config={"variant": "", "agent": "claude-code", "agent_kwargs": ("k=v",)},
        skills=[{"sha256": "1" * 64, "path": "skills/alpha/v2"}],
        image_schema=None,
        kit_commit="abc",
        shipped_components="all",
        attempts=3,
    )
    p2 = resume_guard.build_fingerprint_payload(
        suite="suites/smoke.yaml",
        task_checksums={"task-a": "aaa", "task-b": "bbb"},
        arm_config={"agent": "claude-code", "agent_kwargs": ["k=v"], "variant": ""},
        skills=({"path": "skills/alpha/v2", "sha256": "1" * 64},),
        image_schema="",
        kit_commit="abc",
        shipped_components="all",
        attempts=3,
    )
    assert resume_guard.compute_fingerprint(p1) == resume_guard.compute_fingerprint(p2)


def test_write_and_verify_matching_excluded_trial_resume_succeeds(tmp_path: Path):
    payload = _sample_payload()
    fp_path = resume_guard.write_fingerprint(tmp_path, payload)
    assert fp_path == tmp_path / "resume_fingerprint.json"
    assert fp_path.is_file()

    digest = resume_guard.verify_resume_fingerprint(tmp_path, payload)
    assert digest == resume_guard.compute_fingerprint(payload)


def test_refuses_mismatch_and_names_every_changed_field(tmp_path: Path):
    original = _sample_payload()
    resume_guard.write_fingerprint(tmp_path, original)

    modified = _sample_payload(
        arm_config=_sample_arm_config(model="anthropic/other_model", agent_version="2.1.999"),
        attempts=5,
        skills=[{"path": "skills/alpha/v2", "sha256": "b" * 64}],
        task_checksums={"task-a": "sha256:changed", "task-b": "sha256:bbb"},
        kit_commit="f" * 40,
    )
    with pytest.raises(ValueError) as exc_info:
        resume_guard.verify_resume_fingerprint(tmp_path, modified)
    msg = str(exc_info.value)
    assert "arm_config.model" in msg
    assert "arm_config.agent_version" in msg
    assert "attempts" in msg
    assert "skills" in msg
    assert "task_checksums" in msg
    assert "kit_commit" in msg
    assert "suite" not in msg
    assert "image_schema" not in msg


@pytest.mark.parametrize(
    "field,new_val,expected_name",
    [
        ("suite", "suites/other.yaml", "suite"),
        ("task_checksums", {"task-a": "sha256:zzz"}, "task_checksums"),
        ("arm_config", _sample_arm_config(agent="codex"), "arm_config.agent"),
        ("arm_config", _sample_arm_config(agent_version="9.9.9"), "arm_config.agent_version"),
        ("arm_config", _sample_arm_config(model="openai/gpt-5"), "arm_config.model"),
        ("arm_config", _sample_arm_config(variant="no-policy-tier"), "arm_config.variant"),
        ("arm_config", _sample_arm_config(agent_kwargs=["reasoning_effort=low"]), "arm_config.agent_kwargs"),
        ("arm_config", _sample_arm_config(mcp_servers=["other.json"]), "arm_config.mcp_servers"),
        ("arm_config", _sample_arm_config(settings="sha256:other-settings"), "arm_config.settings"),
        ("skills", [{"path": "skills/beta/v2", "sha256": "a" * 64}], "skills"),
        ("image_schema", "other_cat.cap_images", "image_schema"),
        ("kit_commit", "1" * 40, "kit_commit"),
        ("shipped_components", "config", "shipped_components"),
        ("attempts", 10, "attempts"),
    ],
)
def test_refuses_every_individual_field_change(tmp_path: Path, field: str, new_val, expected_name: str):
    resume_guard.write_fingerprint(tmp_path, _sample_payload())
    with pytest.raises(ValueError, match=expected_name):
        resume_guard.verify_resume_fingerprint(tmp_path, _sample_payload(**{field: new_val}))


def test_skill_identity_distinguishes_same_version_dirname_and_content_edits(tmp_path: Path):
    skills_root = tmp_path / "skills_root"
    skill_a = skills_root / "skills" / "alpha" / "v2"
    skill_b = skills_root / "skills" / "beta" / "v2"
    skill_a.mkdir(parents=True)
    skill_b.mkdir(parents=True)
    (skill_a / "SKILL.md").write_text("# Alpha\n", encoding="utf-8")
    (skill_b / "SKILL.md").write_text("# Alpha\n", encoding="utf-8")

    p_alpha = _sample_payload(skills=resume_guard.skill_entries([skill_a], skills_root=skills_root))
    p_beta = _sample_payload(skills=resume_guard.skill_entries([skill_b], skills_root=skills_root))
    assert p_alpha["skills"][0]["path"] == "skills/alpha/v2"
    assert p_beta["skills"][0]["path"] == "skills/beta/v2"
    assert resume_guard.compute_fingerprint(p_alpha) != resume_guard.compute_fingerprint(p_beta)

    (skill_a / "SKILL.md").write_text("# Alpha edited\n", encoding="utf-8")
    p_alpha_edited = _sample_payload(skills=resume_guard.skill_entries([skill_a], skills_root=skills_root))
    assert resume_guard.compute_fingerprint(p_alpha) != resume_guard.compute_fingerprint(p_alpha_edited)


def test_refuses_corrupt_json_fail_closed(tmp_path: Path):
    (tmp_path / "resume_fingerprint.json").write_text("{not valid json", encoding="utf-8")
    with pytest.raises(ValueError, match="corrupt or invalid JSON"):
        resume_guard.verify_resume_fingerprint(tmp_path, _sample_payload())


def test_refuses_missing_required_keys_fail_closed(tmp_path: Path):
    (tmp_path / "resume_fingerprint.json").write_text(
        json.dumps({"schema": 1, "fingerprint": "abc", "inputs": {"suite": "s"}}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="missing required input keys"):
        resume_guard.verify_resume_fingerprint(tmp_path, _sample_payload())


def test_refuses_tampered_digest_fail_closed(tmp_path: Path):
    payload = _sample_payload()
    fp_path = resume_guard.write_fingerprint(tmp_path, payload)
    body = json.loads(fp_path.read_text(encoding="utf-8"))
    body["fingerprint"] = "0" * 64
    fp_path.write_text(json.dumps(body), encoding="utf-8")
    with pytest.raises(ValueError, match="corrupt fingerprint digest"):
        resume_guard.verify_resume_fingerprint(tmp_path, payload)


def test_fresh_install_no_data_empty_job_dir_and_empty_inputs(tmp_path: Path):
    """fresh install, no data: empty task_checksums/skills/arm_config writes cleanly and missing file refuses resume."""
    empty_payload = resume_guard.build_fingerprint_payload(
        suite="",
        task_checksums={},
        arm_config={},
        skills=[],
        image_schema="",
        kit_commit="",
        shipped_components="",
        attempts=1,
    )
    with pytest.raises(ValueError, match="missing"):
        resume_guard.verify_resume_fingerprint(tmp_path, empty_payload)

    assert resume_guard.task_checksums_from_job_dir(tmp_path) == {}
    resume_guard.write_fingerprint(tmp_path, empty_payload)
    assert resume_guard.verify_resume_fingerprint(tmp_path, empty_payload) == resume_guard.compute_fingerprint(empty_payload)


def _setup_excluded_trial_job_dir(job_dir: Path) -> None:
    trial = job_dir / "t__1"
    trial.mkdir(parents=True)
    (job_dir / "config.json").write_text("{}", encoding="utf-8")
    (job_dir / "lock.json").write_text(json.dumps({"tasks": {"task-a": {"checksum": "sha256:aaa"}}}), encoding="utf-8")
    (trial / "result.json").write_text(
        json.dumps({"exception_info": {"exception_type": "AgentTimeoutError", "retryable": True}}),
        encoding="utf-8",
    )


def _make_plan_and_args(tmp_path: Path, local_out: Path, volume: Path, **arg_overrides):
    skill_dir = tmp_path / "skills_root" / "skills" / "alpha" / "v2"
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text("# Alpha v2\n", encoding="utf-8")
    settings_dir = tmp_path / "settings"
    settings_dir.mkdir(parents=True, exist_ok=True)
    (settings_dir / "50-kit.json").write_text("{}\n", encoding="utf-8")

    plan = harbor_job.ArmPlan(
        arm=Arm(name="current", run_id="job-resume-1", model="anthropic/m1", skills=(), mcp_servers=("dbsql.json",), variant=""),
        local_out=local_out,
        cmd=["harbor", "run"],
        settings_dirs=[str(settings_dir)],
        agent_kwargs=["reasoning_effort=high"],
        skill_dirs=[skill_dir],
        mcp=["dbsql.json"],
        copy_workers=1,
    )
    args_dict = {
        "code_dir": str(Path(__file__).resolve().parents[2] / "evals" / "harbor"),
        "rerun_excluded": True,
        "volume": str(volume),
        "suite": "suites/smoke.yaml",
        "agent": "claude-code",
        "agent_version": "2.1.312",
        "skills_root": str(tmp_path / "skills_root"),
        "image_schema": "test_cat.cap_images",
        "kit_commit": "0" * 40,
        "shipped_components": "all",
        "attempts": 3,
    }
    args_dict.update(arg_overrides)
    return plan, SimpleNamespace(**args_dict)


def test_harbor_job_run_arm_rerun_excluded_refuses_missing_and_mismatched_fingerprint(tmp_path: Path, monkeypatch):
    """Drive the real rerun_excluded branch in harbor_job.run_arm:
    - Pre-existing job_dir without resume_fingerprint.json MUST refuse fail-closed (never write it on resume).
    - Pre-existing job_dir with mismatched resume_fingerprint.json MUST refuse fail-closed naming the changed field.
    - Fresh first-run post-Harbor pass writes resume_fingerprint.json and allows excluded-trial resume.
    """
    volume = tmp_path / "volume"
    volume.mkdir()

    # 1) Pre-existing job_dir with MISSING resume_fingerprint.json -> must refuse fail-closed, never create it!
    local_missing = tmp_path / "local_missing"
    job_missing = local_missing / "2026-12-01__00-00-00"
    _setup_excluded_trial_job_dir(job_missing)
    plan_missing, args_missing = _make_plan_and_args(tmp_path, local_missing, volume)

    calls: list[list[str]] = []

    def fake_run_noop(cmd, env=None, cwd=None, stdout=None, **_):
        calls.append(list(cmd))
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(harbor_job.subprocess, "run", fake_run_noop)
    monkeypatch.setattr(harbor_job, "to_rerun", lambda _jd: [(job_missing / "t__1", "AgentTimeoutError")])

    with pytest.raises(ValueError, match="missing"):
        harbor_job.run_arm(plan_missing, args_missing, {}, (), lambda _p: [])
    assert not (job_missing / resume_guard.FINGERPRINT_FILENAME).exists()
    assert len(calls) == 1  # harbor job resume was NEVER invoked

    # 2) Pre-existing job_dir with MISMATCHED resume_fingerprint.json -> must refuse naming changed field!
    local_mismatch = tmp_path / "local_mismatch"
    job_mismatch = local_mismatch / "2026-12-01__00-00-01"
    _setup_excluded_trial_job_dir(job_mismatch)
    plan_mm, args_mm = _make_plan_and_args(tmp_path, local_mismatch, volume)
    from cap_harbor.results import digest

    orig_payload = resume_guard.build_fingerprint_payload(
        suite=args_mm.suite,
        task_checksums=resume_guard.task_checksums_from_job_dir(job_mismatch),
        arm_config=harbor_job.arm_config(args_mm, plan_mm, digest),
        skills=resume_guard.skill_entries(plan_mm.skill_dirs, skills_root=Path(args_mm.skills_root)),
        image_schema=args_mm.image_schema,
        kit_commit=args_mm.kit_commit,
        shipped_components=args_mm.shipped_components,
        attempts=args_mm.attempts,
    )
    resume_guard.write_fingerprint(job_mismatch, orig_payload)

    calls.clear()
    args_mm_changed = _make_plan_and_args(tmp_path, local_mismatch, volume, agent_version="2.1.999")[1]
    monkeypatch.setattr(harbor_job, "to_rerun", lambda _jd: [(job_mismatch / "t__1", "AgentTimeoutError")])
    with pytest.raises(ValueError, match="arm_config\\.agent_version"):
        harbor_job.run_arm(plan_mm, args_mm_changed, {}, (), lambda _p: [])
    assert len(calls) == 1

    # 3) Fresh first-run post-Harbor pass creates job_dir, writes resume_fingerprint.json, verifies, and runs resume!
    local_fresh = tmp_path / "local_fresh"
    local_fresh.mkdir()
    plan_fresh, args_fresh = _make_plan_and_args(tmp_path, local_fresh, volume)
    job_fresh = local_fresh / "2026-12-01__00-00-02"
    fresh_calls: list[list[str]] = []

    def fake_run_fresh(cmd, env=None, cwd=None, stdout=None, **_):
        fresh_calls.append(list(cmd))
        if "run" in cmd:
            _setup_excluded_trial_job_dir(job_fresh)
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(harbor_job.subprocess, "run", fake_run_fresh)
    monkeypatch.setattr(harbor_job, "to_rerun", lambda _jd: [(job_fresh / "t__1", "AgentTimeoutError")])
    outcome = harbor_job.run_arm(plan_fresh, args_fresh, {}, (), lambda _p: [])
    assert outcome.returncode == 0
    assert (job_fresh / resume_guard.FINGERPRINT_FILENAME).is_file()
    assert len(fresh_calls) == 2
    assert "resume" in fresh_calls[1]


@pytest.mark.parametrize("remaining", [0, 1, 2, None])
def test_round_reports_persistent_exclusions_without_more_retries(tmp_path, monkeypatch, capsys, remaining):
    local_out = tmp_path / "local"
    plan, args = _make_plan_and_args(tmp_path, local_out, tmp_path / "volume")
    job = local_out / "round-01"
    calls = []
    checks = []

    def run(cmd, **_):
        calls.append(cmd)
        if "run" in cmd:
            _setup_excluded_trial_job_dir(job)
        return SimpleNamespace(returncode=0)

    def excluded(job_dir):
        checks.append(job_dir)
        if len(checks) == 2 and remaining is None:
            raise ValueError("private diagnostic")
        return [(job_dir / "t__1", "SandboxBuildFailedError")] * (1 if len(checks) == 1 else remaining)

    monkeypatch.setattr(harbor_job.subprocess, "run", run)
    monkeypatch.setattr(harbor_job, "to_rerun", excluded)
    assert harbor_job.run_arm_round(plan, 1, args, {}) == (0, 0)
    assert checks == [job, job]
    assert len(calls) == 2 and "resume" in calls[1]
    out = capsys.readouterr().out
    assert "private diagnostic" not in out and "t__1" not in out
    assert ("[round 1] retry left 1 excluded trials" in out) is (remaining == 1)
    assert ("retry left" in out) is (remaining == 1)


@pytest.mark.parametrize("attempts", [1, 3])
def test_single_setup_reports_one_round_only_for_a_single_attempt(tmp_path, monkeypatch, capsys, attempts):
    local = tmp_path / "local"
    local.mkdir()
    plan, args = _make_plan_and_args(tmp_path, local, tmp_path / "volume",
                                      study_run_kind="measurement", attempts=attempts)
    calls = []

    def fake_run(cmd, **_):
        calls.append(cmd)
        if "run" in cmd:
            _setup_excluded_trial_job_dir(local / "job")
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(harbor_job.subprocess, "run", fake_run)
    monkeypatch.setattr(harbor_job, "to_rerun", lambda job: [(job / "t__1", "SandboxBuildFailedError")])
    outcome = harbor_job.run_arm(plan, args, {}, (), lambda _: [])
    assert outcome.returncode == 0 and len(calls) == 2
    out = capsys.readouterr().out
    for marker in ("harbor exit 0", "re-running 1 excluded trials", "harbor resume exit 0", "retry left 1 excluded trials"):
        assert (f"[round 1] {marker}" in out) is (attempts == 1)


def test_run_arm_older_killed_job_dir_without_fingerprint_fails_closed(tmp_path, monkeypatch):
    """Picking an older, killed job_dir with no resume_fingerprint.json must fail closed and never resume."""
    volume = tmp_path / "volume"
    volume.mkdir()
    local_out = tmp_path / "local_older_killed"
    older_killed = local_out / "2026-11-30__12-00-00"
    _setup_excluded_trial_job_dir(older_killed)
    # No resume_fingerprint.json exists on the older killed job_dir (e.g. killed mid-run before fingerprinting).
    assert not (older_killed / resume_guard.FINGERPRINT_FILENAME).exists()

    plan, args = _make_plan_and_args(tmp_path, local_out, volume)
    calls: list[list[str]] = []

    def fake_run_no_new_dir(cmd, env=None, cwd=None, stdout=None, **_):
        # Simulates harbor exiting without creating a newer job_dir, so run_arm picks the older killed job_dir.
        calls.append(list(cmd))
        return SimpleNamespace(returncode=1)

    monkeypatch.setattr(harbor_job.subprocess, "run", fake_run_no_new_dir)
    monkeypatch.setattr(harbor_job, "to_rerun", lambda jd: [(jd / "t__1", "AgentTimeoutError")])

    with pytest.raises(ValueError, match="missing"):
        harbor_job.run_arm(plan, args, {}, (), lambda _p: [])
    assert not (older_killed / resume_guard.FINGERPRINT_FILENAME).exists()
    assert len(calls) == 1  # harbor job resume was NEVER invoked on the older killed dir
