"""Only contracts coupled to the sealed reference can publish accepted answers."""

import os
from pathlib import Path
from types import SimpleNamespace

import harbor_job
import pytest

from cap_harbor.protected_submissions import ReaderError, _answer, apply_grades


def trial(tid, *, reward=1, valid=True):
    return dict(trial_id=tid, run_id="job-2", task_name="project/one", task_checksum="test",
                labels={"arm": "current"}, reward=reward, reward_valid=valid,
                rewards={"reward": reward, "metric.answer_correct": reward, "integrity": 1})


def decision(hit):
    return ("job-2", "project/one", "test"), hit, 2


def test_business_score_requires_both_contract_and_protected_answer():
    rows = [trial("match"), trial("different"), trial("incomplete", reward=0), trial("excluded", valid=False)]
    verdicts = dict(zip((row["trial_id"] for row in rows), map(decision, [True, False, True, None]), strict=True))
    apply_grades(rows, verdicts)
    assert [row["reward"] for row in rows] == [1, 0, 0, 1]
    for row in rows[:-1]:
        assert row["rewards"]["metric.answer_correct"] == row["rewards"]["reward"] == row["reward"]
        assert row["rewards"]["integrity"] == 1
        assert row["labels"] == {"arm": "current", "protected_grade": "verified", "reference_version": "2"}
    assert rows[-1] == trial("excluded", valid=False)


@pytest.mark.parametrize("changes", [
    {"trial_id": "other"}, {"task_name": "project/two"}, {"run_id": "job-1"}, {"task_checksum": "another"},
    {"reward": 0.4}, {"reward": 0},
])
def test_no_attempt_substitution(changes):
    with pytest.raises(ReaderError):
        apply_grades([trial("a") | changes], {"a": decision(True)})


def test_missing_key_result_is_distinct_from_a_wrong_answer():
    for decisions in ({}, {"a": decision(None)}, {"a": decision(1)}):
        with pytest.raises(ReaderError):
            apply_grades([trial("a")], decisions)


def test_preserves_failed_integrity_even_without_metrics():
    record = trial("a", reward=0)
    record["rewards"] = {"reward": 0, "integrity": 0}
    apply_grades([record], {"a": decision(False)})
    assert record["reward"] == 0
    assert record["rewards"] == {"reward": 0, "metric.answer_correct": 0, "integrity": 0}
    assert record["labels"]["protected_grade"] == "verified"


def test_model_free_proof_cannot_enable_standalone_publication():
    args = dict(task_path="/local", suite="", dataset="", results_table="", arms="", agent="oracle", attempts=1,
                n_concurrent=1, shipped_components="none", rerun_excluded=False)
    for agent in ("oracle", "nop"):
        assert harbor_job.synthetic_contract_control(SimpleNamespace(**(args | {"agent": agent})), {})
    for override in ({"agent": "codex"}, {"suite": "tasks.yaml"}, {"results_table": "results"},
                     {"attempts": 2}, {"arms": "[]"}, {"task_path": ""}, {"rerun_excluded": True}):
        assert not harbor_job.synthetic_contract_control(SimpleNamespace(**(args | override)), {})
    assert not harbor_job.synthetic_contract_control(SimpleNamespace(**args), {"study_id": "example"})


def test_bound_file_only(tmp_path):
    folder = tmp_path / "artifacts/app"
    folder.mkdir(parents=True)
    assert _answer(tmp_path) is None
    path = folder / "answer.json"
    path.write_text("a" * 8192)
    assert len(_answer(tmp_path)) == 4097
    path.rename(tmp_path / "other")
    path.symlink_to(tmp_path / "other")
    with pytest.raises(OSError):
        _answer(tmp_path)
    path.unlink()
    os.link(tmp_path / "other", path)
    with pytest.raises(ReaderError):
        _answer(tmp_path)
    folder.rename(tmp_path / "local")
    folder.symlink_to(tmp_path / "local")
    with pytest.raises(ReaderError):
        _answer(tmp_path)


def test_standalone_runs_cannot_convert_format_checks_into_published_scores(tmp_path: Path):
    task = tmp_path / "tasks/example/item"
    task.mkdir(parents=True)
    (task / "task.toml").write_text('[metadata]\nstudio_answer_type = "string"\n')
    (tmp_path / "suite.yaml").write_text("tasks:\n  - path: tasks/example/item\n")
    for selection in ({"task_path": str(task)}, {"suite": "suite.yaml"}):
        with pytest.raises(ValueError, match="sealed first readout"):
            harbor_job.stage_canaries(tmp_path, **selection)
    assert not harbor_job.stage_canaries(tmp_path, suite="suite.yaml", protected=True)[0]
