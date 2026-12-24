"""Baseline isolation for paired data readers. Run the real gate against synthetic trial rows."""

import json
import sys
from datetime import datetime, timedelta, timezone

import pytest

import gate
from cap_harbor import arms
from test_gate import fake_gate_env, usage_row

PAIR = "a" * 64
MODEL = "openai/kit.cap_gateway.coding_astra"
STUDY = {"study_id": "demo", "study_revision": "1", "study_run_kind": "measurement",
         "value_card_digest": "1" * 64, "study_lock_digest": "2" * 64, "study_suite_digest": "3" * 64}
PLAN = {"job_key": "cap_harbor_codex", "current_model": MODEL, "reasoning_effort": "high", "attempts": 1,
        "n_concurrent": 2, "shipped_components": "none",
        "arms": [{"name": "modeled-data", "reader_pair": PAIR,
                  "mcp_servers": arms.ONTOLOGY_SERVER, "mcp_tools": arms.ONTOLOGY_TOOLS}]}
SERVER = f"{arms.ONTOLOGY_SERVER.replace('.', '-')}=https://ws.example/ai-gateway/mcp-services/{arms.ONTOLOGY_SERVER}"


def _rows(day, side=None):
    comparison = f"job-{day}"
    modeled = side == "modeled-data"
    run_id = comparison + ("-modeled-data" if modeled else "")
    labels = {"harbor_version": "0.26.0", "arm": side or "current", "comparison": comparison,
              "arm_config_digest": "4" * 64}
    if side:
        labels.update(**STUDY, study_reader_pair=PAIR, study_reader_id=("b" if modeled else "c") * 64,
                      mcp_tools=arms.ONTOLOGY_TOOLS)
    return [
        {**usage_row(run_id, f"t{i}__0", f"t{i}", float(modeled or i > 0)),
         "started_at": datetime(2026, 12, 1, tzinfo=timezone.utc) + timedelta(days=day),
         "harness": "codex", "harness_version": "1.0", "model": MODEL, "reasoning_effort": "high",
         "suite_digest": STUDY["study_suite_digest"], "skills": [], "mcp_servers": [SERVER] if side else [],
         "policy_digest": "5" * 64, "labels": labels.copy(), "rewards": {"metric.score": 0.5},
         "variant": "study:explicit-components" + ("+arm:modeled-data" if modeled else "")}
        for i in range(4)
    ]


@pytest.fixture
def judge(monkeypatch, tmp_path):
    actual = gate.judge
    reports = {}

    def capture(a, *args):
        reports[a.run_id] = actual(a, *args)
        return reports[a.run_id]

    monkeypatch.setattr(gate, "judge", capture)

    def run(rows, run_id, *, named="", accepted=""):
        spec = {"study_id": STUDY["study_id"], "revision_num": 1, "status": "study_locked",
                "value_card_digest": STUDY["value_card_digest"], "study_lock_digest": STUDY["study_lock_digest"],
                "arms_plan_json": json.dumps(PLAN)}
        writes = fake_gate_env(monkeypatch, {"v": rows, "t": rows, "specs": [spec]},
                               logged_runs=sorted({r["run_id"] for r in rows}))
        args = ["gate.py", "--run-id", run_id, "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
                "--study-specs-table", "specs", "--attempts", "1", "--baseline-run-ids", named, "--print-only"]
        if accepted:
            path = tmp_path / "accepted.yaml"
            path.write_text(f"- {{run_id: {accepted}, accepted_on: '2026-12-01', reason: prior}}\n")
            args.extend(["--accepted", str(path)])
        monkeypatch.setattr(sys, "argv", args)
        try:
            gate.main()
        finally:
            assert not writes
        return reports

    return run


@pytest.mark.parametrize("accepted", ["", "job-1"])
def test_only_same_run_current_can_supply_a_reader_baseline(judge, accepted):
    history = _rows(1) + _rows(2, "current") + _rows(2, "modeled-data")
    candidate = _rows(3, "modeled-data")
    candidate[-1]["task_checksum"] = "changed"
    reports = judge(history + _rows(3, "current") + candidate, "job-3", accepted=accepted)
    current, modeled = reports["job-3"], reports["job-3-modeled-data"]
    assert current["verdict"] == "no_baseline" and current["baseline_run_ids"] == []
    assert "reader" in current["card"]["card.baseline"]
    assert current["metric_cis"][0]["baseline_trials"] == 0
    assert modeled["baseline_run_ids"] == ["job-3"]
    assert modeled["card"]["card.study_evidence_status"] == "eligible"
    assert modeled["card"]["differences"] == {"t0": 1.0, "t1": 0.0, "t2": 0.0}
    assert modeled["card"]["card.new_tasks"] == "t3 (checksum changed)"
    assert modeled["metric_cis"][0]["baseline_trials"] == 3


@pytest.mark.parametrize("named,expected", [("job-3", ["job-3"]), ("", [])])
def test_standalone_regate_of_modeled_arm_only_uses_its_explicit_current(judge, named, expected):
    rows = _rows(2, "modeled-data") + _rows(3, "current") + _rows(3, "modeled-data")
    assert judge(rows, "job-3-modeled-data", named=named)["job-3-modeled-data"]["baseline_run_ids"] == expected


def test_missing_reader_labels_cannot_turn_a_sealed_measurement_into_an_ordinary_run(judge):
    control = _rows(3, "current")
    for row in control:
        del row["labels"]["study_reader_pair"], row["labels"]["study_reader_id"]
    reports = judge(_rows(1) + control + _rows(3, "modeled-data"), "job-3")
    for report in reports.values():
        assert report["card"]["card.study_evidence_status"] == "ineligible"
        assert report["baseline_run_ids"] == []


def test_ordinary_rolling_skips_whole_reader_runs_and_backfills_eligible_history(judge):
    partial = _rows(6)
    partial[-1]["reward_valid"] = False
    partial[-1]["labels"]["study_reader_id"] = ""
    off_slot = _rows(7)
    off_slot[-1]["variant"] = "other"
    off_slot[-1]["labels"]["study_reader_pair"] = PAIR
    history = [row for day in range(1, 5) for row in _rows(day)]
    rows = history + _rows(5, "current") + partial + off_slot + _rows(8)
    report = judge(rows, "job-8")["job-8"]
    assert report["baseline_run_ids"] == ["job-4", "job-3", "job-2"]
    assert report["tasks"]["t1"]["baseline"] == (3, 3)


@pytest.mark.parametrize("run_id,named", [
    ("job-3", "job-1"), ("job-3", "job-2"), ("job-4", "job-2"), ("job-4", "job-1 job-2"),
    ("job-3-modeled-data", "job-2"), ("job-3-modeled-data", "job-3 job-1"),
    ("job-3-modeled-data", "job-2-modeled-data"),
])
def test_named_history_cannot_mix_reader_scopes_or_pool_a_partial_list(judge, run_id, named):
    rows = _rows(1) + _rows(2, "current") + _rows(2, "modeled-data") + _rows(3, "current") + _rows(3, "modeled-data") + _rows(4)
    report = judge(rows, run_id, named=named)[run_id]
    assert report["baseline_run_ids"] == [] and report["card"]["differences"] == {}
    assert report["card"]["card.incomplete_kinds"] == "baseline_incomplete"
    assert any("reader" in reason for reason in report["reasons"])
    assert all(r["baseline_trials"] == 0 and r["delta"] is None for r in report["metric_cis"])


@pytest.mark.parametrize("key,value", [("study_reader_pair", "d" * 64), ("study_reader_id", "c" * 64)])
def test_mixed_reader_assignment_on_excluded_attempt_cannot_authorize_a_named_pair(judge, key, value):
    rows = _rows(1, "current") + _rows(1, "modeled-data")
    rows.append({**rows[-1], "reward_valid": False, "trial_id": "excluded", "labels": {**rows[-1]["labels"], key: value}})
    report = judge(rows, "job-1")["job-1-modeled-data"]
    assert report["card"]["card.study_evidence_status"] == "ineligible"
    assert report["baseline_run_ids"] == []


@pytest.mark.parametrize("side", ["current", "modeled-data"])
def test_reader_runs_cannot_become_accepted_legacy_history(judge, side):
    prior = _rows(1, side)
    with pytest.raises(ValueError, match="accepted.yaml.*reader"):
        judge(prior + _rows(2), "job-2", accepted=prior[0]["run_id"])
