"""A declared comparison uses the production judge and creates no extra gate rows or MLflow runs."""

import json
import sys

import pytest

import gate
from test_gate import fake_gate_env, usage_row


def run_pair(monkeypatch, tmp_path, case="normal"):
    suite = "a" * 64
    labels = {"study_id": "demo", "study_revision": "2", "study_run_kind": "measurement", "comparison": "job-1",
              "study_lock_digest": "b" * 64, "value_card_digest": "c" * 64, "study_suite_digest": suite}
    plan = {"attempts": 5, "arms": [{"name": "v2"}, {"name": "v3"}]}
    if case != "legacy":
        plan["report_pair"] = {"reference": "v2", "candidate": "v3"}
    specs = [{**labels, "status": "study_locked", "revision_num": 2, "arms_plan_json": json.dumps(plan),
              "claims_matrix_json": '{"suite_name":"suites/x.yaml"}'}]
    (tmp_path / "suites").mkdir(exist_ok=True)
    (tmp_path / "suites/x.profile.yaml").write_text('margin: 0.05\nmargin_rationale: "customer tolerance"\nanchors: []\n')
    trials, usage, runs = [], [], []
    for num, (name, scores) in enumerate([("current", [1, 1, 2, 2]), ("v2", [3, 4, 4, 4]), ("v3", [2, 3, 3, 4])]):
        run_id = "job-1" if not num else "job-1-" + name
        runs.append(run_id)
        for task in range(12):
            for attempt in range(5):
                result = float(attempt < scores[task % 4])
                row = usage_row(run_id, f"t{task}__{attempt}", f"t{task}", result)
                row.update(suite_digest=suite, rewards={"metric.accepted": result})
                if case == "command" and num:
                    row["harness"] = "command"
                meta = {**labels, "arm": name, "arm_config_digest": str(num) * 64}
                if case == "command" and num:
                    meta.update(byo_artifact_pinning="requirements_hashes", byo_requirements_digest=str(num) * 64)
                if num == 2 and not task and not attempt:
                    if case == "mixed":
                        meta["arm_config_digest"] = "f" * 64
                    if case == "checksum":
                        row["task_checksum"] = "other"
                    if case == "unpinned":
                        meta["byo_artifact_pinning"] = "unpinned"
                if case == "weights" and num and task < 4:
                    # Two easy and two hard tasks. The raw trial means rise from .4 to .7
                    # while both easy and hard task scores fall.
                    scores_by_arm = {1: [[1], [1], [1, 0, 0, 0], [1, 0, 0, 0]],
                                     2: [[1, 1, 1, 1], [1, 1, 1, 0], [0], [0]]}
                    observations = scores_by_arm[num][task]
                    if attempt < len(observations):
                        row["rewards"]["metric.conformance"] = observations[attempt]
                if case == "same":
                    meta["arm_config_digest"] = "1" * 64
                if case == "changed" and num == 1 and not attempt:
                    meta["study_lock_digest"] = "f" * 64
                usage.append(row)
                trials.append({**row, "labels": meta, "variant": f"arm:{name}" if num else None})
    output = []
    writes = fake_gate_env(monkeypatch, {"v": usage, "t": trials, "i": [], "q": [], "r": [], "specs": specs},
                           logged_runs=runs, captured_rows=output)
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-1", "--trials-table", "t", "--usage-view", "v",
                                     "--results-table", "r", "--experiment", "e", "--integrity-table", "i",
                                     "--review-dataset", "q", "--study-specs-table", "specs", "--attempts", "5",
                                     "--code-dir", str(tmp_path), "--wait-minutes", "0"])
    gate.main()
    assert writes.count("saveAsTable r") == len(output) == 3
    assert writes.count("log_metrics") == 3
    return [r["labels"] for r in output]


@pytest.mark.parametrize("case", ["normal", "command"])
def test_pair_detects_regression_and_keeps_original_verdicts(monkeypatch, tmp_path, case):
    base, old, new = run_pair(monkeypatch, tmp_path, case)
    assert "card.study_pair" not in base
    assert old["card.study_pair"] == new["card.study_pair"]
    result = json.loads(new["card.study_pair"])
    assert result["verdict"] == "worse"
    assert result["delta"] == pytest.approx(-.15)
    assert result["low"] < result["high"] < 0
    assert result["tasks"] == 12
    assert result["metrics"][0]["delta"] == pytest.approx(-.15)
    assert result["metrics"][0]["n_tasks"] == 12
    if case == "normal":
        assert old["card.better"] == new["card.better"] == "true"
    else:
        assert old["card.incomplete_kinds"] == new["card.incomplete_kinds"] == "baseline_incomplete"


def test_matched_metric_does_not_reverse_direction_with_unbalanced_observation_counts(monkeypatch, tmp_path):
    report = json.loads(run_pair(monkeypatch, tmp_path, "weights")[-1]["card.study_pair"])
    metric = next(m for m in report["metrics"] if m["metric_name"] == "conformance")
    assert metric["n_tasks"] == 4
    assert metric["baseline_trials"] == metric["cand_trials"] == 10
    assert metric["baseline_mean"] == .625
    assert metric["arm_mean"] == .4375
    assert metric["delta"] == -.1875


@pytest.mark.parametrize("case", ["legacy", "checksum", "mixed", "unpinned", "changed", "same"])
def test_pair_withheld(monkeypatch, tmp_path, case):
    assert all("card.study_pair" not in row for row in run_pair(monkeypatch, tmp_path, case))
