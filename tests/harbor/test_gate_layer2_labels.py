"""Tests for Fable R1/R3 gate layer-2 labels: total_tokens_per_trial, tool_calls_per_trial, task_movement."""

from __future__ import annotations

import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import gate
from test_gate import fake_gate_env, usage_row

DAY = datetime(2026, 12, 5, tzinfo=timezone.utc)


def _run_gate_layer2(
    monkeypatch,
    tmp_path: Path,
    *,
    base_rewards: list[float],
    cand_specs: list[dict],
    incomplete: bool = False,
    with_baseline: bool = True,
):
    suites_dir = tmp_path / "suites"
    suites_dir.mkdir(exist_ok=True)
    (suites_dir / "x.profile.yaml").write_text("margin: 0.10\nanchors: []\n", encoding="utf-8")

    usage, trials = [], []
    if with_baseline:
        for i, rew in enumerate(base_rewards):
            task = f"task-{i:02d}"
            u = {
                **usage_row("job-base", f"{task}__0", task, rew),
                "started_at": DAY,
                "finished_at": DAY + timedelta(minutes=2),
                "recorded_at": DAY + timedelta(minutes=2),
                "destination_models": ["claude-sonnet-5-5"],
                "input_tokens": 100_000,
                "output_tokens": 10_000,
                "model_requests": 1,
                "gateway_output_tokens": 10_000,
            }
            usage.append(u)
            trials.append({**u, "labels": {"harbor_version": "0.26.0"}, "tool_calls": 5})

    for i, spec in enumerate(cand_specs):
        task = f"task-{i:02d}"
        out_tok = spec.get("output_tokens", 10_000)
        u = {
            **usage_row("job-cand", f"{task}__0", task, spec.get("reward", 1.0)),
            "started_at": DAY + timedelta(days=1),
            "finished_at": DAY + timedelta(days=1, minutes=2),
            "recorded_at": DAY + timedelta(days=1, minutes=2),
            "destination_models": ["claude-sonnet-5-5"],
            "input_tokens": spec.get("input_tokens", 100_000),
            "output_tokens": out_tok,
            "model_requests": 1,
            "gateway_output_tokens": out_tok or 0,
        }
        if spec.get("reward_valid") is False:
            u["reward_valid"] = False
            u["reward"] = None
        usage.append(u)
        trials.append({
            **u,
            "labels": {"harbor_version": "0.26.0"},
            "tool_calls": spec.get("tool_calls", None),
        })

    integrity = []
    if incomplete:
        integrity.append({
            "trial_id": usage[-1]["trial_id"],
            "run_id": "job-cand",
            "verdict": "hack",
            "rules_version": "rv-test",
            "scanned_at": DAY + timedelta(days=1, minutes=4),
        })

    captured_rows: list[dict] = []
    captured_dicts: dict[str, dict] = {}
    fake_gate_env(
        monkeypatch,
        {"v": usage, "t": trials, "i": integrity, "q": [], "r": []},
        logged_runs=["job-base", "job-cand"] if with_baseline else ["job-cand"],
        captured_rows=captured_rows,
    )
    sys.modules["mlflow"].log_dict = lambda d, path, *a, **k: captured_dicts.__setitem__(path, d)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "gate.py",
            "--run-id", "job-cand",
            "--trials-table", "t",
            "--usage-view", "v",
            "--results-table", "r",
            "--experiment", "e",
            "--integrity-table", "i",
            "--review-dataset", "q",
            "--attempts", "1",
            "--code-dir", str(tmp_path),
            *(["--baseline-run-ids", "job-base"] if with_baseline else []),
        ],
    )
    gate.main()
    return captured_rows[-1], captured_dicts["gate/report.json"]


def test_layer2_labels_emitted_with_exact_tokens_tool_calls_and_task_movement(monkeypatch, tmp_path):
    """Complete run emits total_tokens_per_trial, tool_calls_per_trial, and +N/=M/-K task_movement."""
    # Baseline: [0, 0, 1, 1, 1]; Candidate: [1, 1, 1, 1, 0] -> +2 improved, =2 unchanged, -1 regressed.
    base_rewards = [0.0, 0.0, 1.0, 1.0, 1.0]
    cand_specs = [
        {"reward": 1.0, "input_tokens": 200_000, "output_tokens": 10_000, "tool_calls": 6},
        {"reward": 1.0, "input_tokens": 300_000, "output_tokens": 20_000, "tool_calls": 8},
        {"reward": 1.0, "input_tokens": 250_000, "output_tokens": 15_000, "tool_calls": 10},
        {"reward": 1.0, "input_tokens": 150_000, "output_tokens": 5_000, "tool_calls": 4},
        {"reward": 0.0, "input_tokens": 400_000, "output_tokens": 30_000, "tool_calls": 12},
    ]
    # Mean total tokens = (210k + 320k + 265k + 155k + 430k) / 5 = 1,380,000 / 5 = 276,000
    # Mean tool calls = (6 + 8 + 10 + 4 + 12) / 5 = 8.00
    row, rep = _run_gate_layer2(monkeypatch, tmp_path, base_rewards=base_rewards, cand_specs=cand_specs)

    assert row["labels"]["card.total_tokens_per_trial"] == "276000"
    assert row["labels"]["card.tool_calls_per_trial"] == "8.00"
    assert row["labels"]["card.task_movement"] == "+2/=2/-1"
    assert rep["card"]["card.total_tokens_per_trial"] == "276000"
    assert rep["card"]["card.tool_calls_per_trial"] == "8.00"
    assert rep["card"]["card.task_movement"] == "+2/=2/-1"


def test_layer2_labels_incomplete_keeps_resource_diagnostics_and_suppresses_task_movement(monkeypatch, tmp_path):
    """Fable R3: Incomplete keeps total_tokens_per_trial & tool_calls_per_trial, but suppresses task_movement."""
    row, _ = _run_gate_layer2(
        monkeypatch,
        tmp_path,
        base_rewards=[0.0, 1.0],
        cand_specs=[
            {"reward": 1.0, "input_tokens": 100_000, "output_tokens": 20_000, "tool_calls": 7},
            {"reward": 1.0, "input_tokens": 200_000, "output_tokens": 40_000, "tool_calls": 9},
        ],
        incomplete=True,
    )
    assert row["verdict"] == "incomplete"
    # Per-trial resource diagnostics remain visible (Fable R3).
    assert row["labels"]["card.total_tokens_per_trial"] == "180000"
    assert row["labels"]["card.tool_calls_per_trial"] == "8.00"
    # Outcome movement is strictly suppressed on Incomplete runs.
    assert "card.task_movement" not in row["labels"]


def test_layer2_labels_missing_data_omitted_never_zero(monkeypatch, tmp_path):
    """Missing token counts, missing tool_calls, and no-baseline runs omit their labels rather than emitting 0."""
    row, _ = _run_gate_layer2(
        monkeypatch,
        tmp_path,
        base_rewards=[],
        cand_specs=[
            {"reward": 1.0, "input_tokens": None, "output_tokens": None, "tool_calls": None},
            {"reward": 0.0, "input_tokens": None, "output_tokens": None, "tool_calls": None},
        ],
        with_baseline=False,
    )
    assert "card.total_tokens_per_trial" not in row["labels"]
    assert "card.tool_calls_per_trial" not in row["labels"]
    assert "card.task_movement" not in row["labels"]


def test_layer2_card_labels_unit_edge_cases():
    """Unit tests covering float-epsilon unchanged threshold, partial missing tool_calls, and non-zero totals."""
    trials = [
        SimpleNamespace(trial_id="t1", input_tokens=100, output_tokens=50),
        SimpleNamespace(trial_id="t2", input_tokens=200, output_tokens=None),
        SimpleNamespace(trial_id="t3", input_tokens=None, output_tokens=None),
    ]
    extra = {
        "t1": SimpleNamespace(tool_calls=3),
        "t2": SimpleNamespace(tool_calls=None),
        "t3": SimpleNamespace(tool_calls=6),
    }
    lbls = gate.layer2_card_labels(
        trials,
        extra,
        task_diffs={"a": 0.25, "b": 0.0, "c": 1e-15, "d": -0.5},
        verdict="no_detectable_change",
    )
    assert lbls == {
        "card.total_tokens_per_trial": "175",
        "card.tool_calls_per_trial": "4.50",
        "card.task_movement": "+1/=2/-1",
    }
