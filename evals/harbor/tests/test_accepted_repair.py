"""The draft-change path checks the latest gate while preserving independent vetoes."""

from datetime import datetime, timezone

import pytest

import gate
from cap_harbor import draft_change
from test_gate import fake_gate_env


def setup_gate(monkeypatch, history, integrity=1.0):
    tables = {
        "t": [{"run_id": "job-1", "trial_id": "a", "suite": "suites/own.yaml", "task_name": "a",
               "reward": 1.0, "rewards": {"integrity": integrity}}],
        "g": [{"run_id": "job-1", "gated_at": datetime(2026, 1, day, tzinfo=timezone.utc) if day else None,
               "verdict": verdict} for day, verdict in history],
        "i": [], "q": [],
    }
    fake_gate_env(monkeypatch, tables, logged_runs=["job-1"])


@pytest.mark.parametrize("history,blocked", [
    ([(1, "Incomplete"), (2, "no_detectable_change")], False),
    ([(2, "regression"), (1, "incomplete")], False),
    ([(1, "no_detectable_change"), (2, "incomplete")], True),
    ([(2, "incomplete"), (1, "incomplete")], True),
    ([(2, "incomplete"), (2, "no_detectable_change")], True),
    ([(2, "no_detectable_change"), (2, "incomplete")], True),
    ([(None, "incomplete"), (2, "no_detectable_change")], True),
])
def test_draft_uses_latest_verdict(monkeypatch, tmp_path, history, blocked):
    setup_gate(monkeypatch, history)

    def check():
        draft_change._verify_baseline_eligibility(
            {"job-1"}, trials_table="t", integrity_table="i", gate_results_table="g", review_dataset="q",
            code_dir=str(tmp_path),
        )

    if blocked:
        with pytest.raises(ValueError, match="judged incomplete"):
            check()
    else:
        check()


@pytest.mark.parametrize("integrity,unjudged", [(0, set()), (1, {"job-1"})])
def test_repair_keeps_independent_integrity_and_mlflow_vetoes(monkeypatch, integrity, unjudged):
    setup_gate(monkeypatch, [(1, "incomplete"), (2, "no_detectable_change")], integrity)
    from pyspark.sql import SparkSession, functions as F

    with pytest.raises(ValueError, match="never a baseline"):
        gate.check_accepted_runs_spark(SparkSession.builder.getOrCreate(), F, {"job-1"},
                                       trials_table="t", integrity_table="i", review_dataset="q", code_dir=None,
                                       gate_results_table="g", unjudged_run_ids=unjudged)
