"""Check both sides of the aggregate-only re-gate clearance contract."""

import hashlib
import json
import sqlite3
import sys
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

import pytest

import gate
from test_gate import fake_gate_env, usage_row

DAY = datetime(2026, 12, 10, 9, 4, 5, 123456, tzinfo=timezone.utc)
KEY = "card.cleared_metric_scans"
SQL = Path(__file__).resolve().parents[3] / "bundles/admin/app/config/queries/eval_run_metrics.obo.sql"


def judge(monkeypatch, answers):
    rows = [usage_row("job-test", f"task-{i}", f"task-{i}", float(i)) for i in range(2)]
    for r in rows:
        r["labels"] = {"harbor_version": "0.26.0"}
        r["rewards"] = {"metric.accepted": r["reward"]}
    scans = [{"run_id": "job-test", "trial_id": rows[1]["trial_id"], "scanned_at": DAY,
              "rules_version": "v1", "verdict": "hack"}]
    reviews = [{"inputs": json.dumps({"trial_id": rows[1]["trial_id"], "rules_version": version}),
                "expectations": json.dumps({"integrity_verdict": {"value": label, "answered_by": source}})}
               for version, label, source in answers]
    output = []
    fake_gate_env(monkeypatch, {"v": rows, "t": rows, "i": scans, "q": reviews, "r": []},
                  logged_runs=["job-test"], captured_rows=output)
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-test", "--trials-table", "t",
                                     "--usage-view", "v", "--experiment", "e", "--results-table", "r",
                                     "--integrity-table", "i", "--review-dataset", "q", "--attempts", "1",
                                     "--wait-minutes", "0"])
    gate.main()
    return output[0]["labels"]


def test_never_publish_a_baseline_clearance_for_a_candidate_trial(monkeypatch):
    # The gate reads the candidate and baseline scans together, keyed by trial ID.
    # Exercise the second guard even if a future import reuses a trial ID.
    latest = gate.latest_integrity

    def with_collision(*args):
        from types import SimpleNamespace

        scans = latest(*args)
        for tid, scan in scans.items():
            scans[tid] = SimpleNamespace(**{**scan.asDict(), "run_id": "job-baseline"})
        return scans

    monkeypatch.setattr(gate, "latest_integrity", with_collision)
    labels = judge(monkeypatch, [("v1", "not_hack", "human:reviewer")])
    assert KEY not in labels


def test_reviewed_trial_matches_only_the_exact_sql_observation(monkeypatch):
    labels = judge(monkeypatch, [("v1", "not_hack", "human:reviewer")])
    assert len(labels[KEY]) == 64
    # Execute the shipped scan clause, emulating the Spark string functions in SQLite.
    sql = SQL.read_text()
    clause = sql[sql.index("AND (COALESCE(li.verdict"):sql.index("AND NOT EXISTS")]
    clause = clause.replace(" AS STRING)", " AS TEXT)")  # SQLite gives STRING numeric affinity.
    statement = f"""
        WITH t(trial_id,run_id,score) AS (VALUES ('job-test-task-0','job-test',0), ('job-test-task-1','job-test',1)),
        li(run_id,verdict,rules_version,scanned_at,flagged_at_time) AS (VALUES ('job-test','hack',:version,:time,:ties)),
        lg(labels,gated_at) AS (VALUES (:labels,:gated))
        SELECT AVG(score), COUNT(*) FROM t CROSS JOIN lg LEFT JOIN li ON t.score=1 WHERE TRUE {clause}
    """
    with closing(sqlite3.connect(":memory:")) as db:
        db.create_function("try_element_at", 2, lambda v, k: json.loads(v).get(k, ""))
        db.create_function("sha2", 2, lambda v, n: hashlib.sha256(v.encode()).hexdigest() if v is not None else None)
        db.create_function("concat", -1, lambda *args: "".join(args) if None not in args else None)
        db.create_function("unix_micros", 1, lambda x: x)
        db.create_function("split", 2, lambda s, sep: json.dumps(s.split(sep)))
        db.create_function("array_contains", 2, lambda items, needle: needle in json.loads(items))
        ts = int(DAY.timestamp()) * 1_000_000 + DAY.microsecond
        args = dict(version="v1", time=ts, ties=1, labels=json.dumps(labels), gated=ts+10)
        assert db.execute(statement, args).fetchone() == (.5, 2)
        for changed in ({"version": "v2"}, {"time": ts+1}, {"ties": 2}, {"labels": "{}"}, {"gated": ts-1}):
            assert db.execute(statement, {**args, **changed}).fetchone() == (0, 1)


@pytest.mark.parametrize("answers", [
    [], [("v0", "not_hack", "human:reviewer")],
    [("v1", "not_hack", "judge:model")],
    [("v1", "not_hack", "rule:review")],
    [("v1", "not_hack", "expiry_default")],
    [("v1", "not_hack", "human:reviewer"), ("v1", "hack", "human:other")],
])
def test_no_clearance_projection_without_matching_human_resolution(monkeypatch, answers):
    assert KEY not in judge(monkeypatch, answers)
