"""Unit tests for evals/harbor/cap_harbor/resume_guard.py (III-5)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from cap_harbor import resume_guard


def _sample_payload(**overrides):
    base = {
        "suite": "suites/smoke.yaml",
        "task_checksums": {"task-a": "sha256:aaa", "task-b": "sha256:bbb"},
        "agent": "claude-code",
        "model": "anthropic/test_cat.cap_gateway.coding_default",
        "variant": "",
        "skills": ["skill-one"],
        "mcp_servers": ["dbsql.json"],
        "arms": [{"name": "current", "run_id": "job-1", "model": "anthropic/test_cat.cap_gateway.coding_default", "variant": ""}],
        "attempts": 3,
    }
    base.update(overrides)
    return resume_guard.build_fingerprint_payload(**base)


def test_deterministic_canonical_fingerprint():
    p1 = resume_guard.build_fingerprint_payload(
        suite="suites/smoke.yaml",
        task_checksums={"task-b": "bbb", "task-a": "aaa"},
        agent="claude-code",
        model="m1",
        variant=None,
        skills=["s1"],
        mcp_servers=["mcp1"],
        arms=[{"variant": "", "name": "current"}],
        attempts=3,
    )
    p2 = resume_guard.build_fingerprint_payload(
        suite="suites/smoke.yaml",
        task_checksums={"task-a": "aaa", "task-b": "bbb"},
        agent="claude-code",
        model="m1",
        variant="",
        skills=("s1",),
        mcp_servers=("mcp1",),
        arms=[{"name": "current", "variant": ""}],
        attempts=3,
    )
    assert resume_guard.compute_fingerprint(p1) == resume_guard.compute_fingerprint(p2)


def test_write_and_verify_matching_resume_succeeds(tmp_path: Path):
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
        model="anthropic/other_model",
        attempts=5,
        skills=["skill-one", "skill-two"],
        task_checksums={"task-a": "sha256:changed", "task-b": "sha256:bbb"},
    )
    with pytest.raises(ValueError) as exc_info:
        resume_guard.verify_resume_fingerprint(tmp_path, modified)
    msg = str(exc_info.value)
    assert "model" in msg
    assert "attempts" in msg
    assert "skills" in msg
    assert "task_checksums" in msg
    assert "suite" not in msg
    assert "agent" not in msg


@pytest.mark.parametrize(
    "field,new_val",
    [
        ("suite", "suites/other.yaml"),
        ("task_checksums", {"task-a": "sha256:zzz"}),
        ("agent", "codex"),
        ("model", "openai/gpt-5"),
        ("variant", "no-policy-tier"),
        ("skills", ["other-skill"]),
        ("mcp_servers", ["other.json"]),
        ("arms", [{"name": "cand", "run_id": "job-1-cand", "model": "m", "variant": "arm:cand"}]),
        ("attempts", 10),
    ],
)
def test_refuses_every_individual_field_change(tmp_path: Path, field: str, new_val):
    resume_guard.write_fingerprint(tmp_path, _sample_payload())
    with pytest.raises(ValueError, match=field):
        resume_guard.verify_resume_fingerprint(tmp_path, _sample_payload(**{field: new_val}))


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
    """fresh install, no data: empty task_checksums/skills/mcp_servers/arms writes cleanly and missing file refuses resume."""
    empty_payload = resume_guard.build_fingerprint_payload(
        suite="",
        task_checksums={},
        agent="claude-code",
        model="m",
        variant="",
        skills=[],
        mcp_servers=[],
        arms=[],
        attempts=1,
    )
    with pytest.raises(ValueError, match="missing"):
        resume_guard.verify_resume_fingerprint(tmp_path, empty_payload)

    assert resume_guard.task_checksums_from_job_dir(tmp_path) == {}
    resume_guard.write_fingerprint(tmp_path, empty_payload)
    assert resume_guard.verify_resume_fingerprint(tmp_path, empty_payload) == resume_guard.compute_fingerprint(empty_payload)
