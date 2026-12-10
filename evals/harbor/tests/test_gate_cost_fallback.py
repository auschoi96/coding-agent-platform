"""Tests for gate/est_list_cost_per_success prices.yaml fallback and card.cost_* labels."""

from __future__ import annotations

import hashlib
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import gate
import pytest
from test_gate import fake_gate_env, usage_row

DAY = datetime(2026, 12, 5, tzinfo=timezone.utc)
PRICES_YAML = (
    "claude-sonnet-5-5:\n"
    "  input: 4.0\n"
    "  cache_read: 0.1\n"
    "  output: 10.0\n"
    "  kind: fitted\n"
    "  source: test\n"
)


def _run_gate_cost(
    monkeypatch,
    tmp_path: Path,
    *,
    cand_rows_spec: list[dict],
    prices_yaml: str | None = PRICES_YAML,
    incomplete: bool = False,
    with_baseline: bool = True,
):
    """Run gate.main() writing to fake harbor_gate_results and return (persisted_row, mlflow_metrics, report)."""
    suites_dir = tmp_path / "suites"
    suites_dir.mkdir(exist_ok=True)
    (suites_dir / "x.profile.yaml").write_text("margin: 0.10\nanchors: []\n", encoding="utf-8")
    prices_argv: list[str] = []
    if prices_yaml is not None:
        envs_dir = tmp_path / "envs" / "prod"
        envs_dir.mkdir(parents=True, exist_ok=True)
        (envs_dir / "prices.yaml").write_text(prices_yaml, encoding="utf-8")
        prices_argv = ["--prices", "envs/prod/prices.yaml"]

    usage, trials = [], []
    n_tasks = len(cand_rows_spec)

    if with_baseline:
        for i in range(n_tasks):
            task = f"task-{i:02d}"
            u = {
                **usage_row("job-base", f"{task}__0", task, 1.0),
                "started_at": DAY,
                "finished_at": DAY + timedelta(minutes=2),
                "recorded_at": DAY + timedelta(minutes=2),
                "destination_models": ["claude-sonnet-5-5"],
                "est_list_cost": None,
                "input_tokens": 100_000,
                "cache_tokens": 0,
                "output_tokens": 10_000,
            }
            usage.append(u)
            trials.append({**u, "labels": {"harbor_version": "0.26.0"}})

    for i, spec in enumerate(cand_rows_spec):
        task = f"task-{i:02d}"
        rew = spec.get("reward", 1.0)
        u = {
            **usage_row("job-cand", f"{task}__0", task, rew),
            "started_at": DAY + timedelta(days=1),
            "finished_at": DAY + timedelta(days=1, minutes=3),
            "recorded_at": DAY + timedelta(days=1, minutes=3),
            "destination_models": list(spec.get("destination_models", ["claude-sonnet-5-5"])),
            "own_service_destination_models": list(spec.get("own_service_destination_models", ["claude-sonnet-5-5"])),
            "other_service_names": list(spec.get("other_service_names", [])),
            "session_ids": list(spec.get("session_ids", [f"sess-{i}"])),
            "model_requests": spec.get("model_requests", 1),
            "gateway_output_tokens": spec.get("output_tokens", 10_000),
            "est_list_cost": spec.get("est_list_cost", None),
            "input_tokens": spec.get("input_tokens", 100_000),
            "cache_tokens": spec.get("cache_tokens", 0),
            "output_tokens": spec.get("output_tokens", 10_000),
        }
        if spec.get("reward_valid") is False:
            u["reward_valid"] = False
            u["reward"] = None
        usage.append(u)
        trials.append({
            **u,
            "labels": {"harbor_version": "0.26.0", **spec.get("labels", {})},
        })

    integrity = []
    if incomplete:
        # Unreviewed scanner hack on candidate -> verdict == "incomplete"
        integrity.append({
            "trial_id": usage[-1]["trial_id"],
            "run_id": "job-cand",
            "verdict": "hack",
            "rules_version": "rv-test",
            "scanned_at": DAY + timedelta(days=1, minutes=4),
        })

    captured_rows: list[dict] = []
    captured_metrics: list[dict] = []
    captured_dicts: dict[str, dict] = {}
    fake_gate_env(
        monkeypatch,
        {"v": usage, "t": trials, "i": integrity, "q": [], "r": []},
        logged_runs=["job-base", "job-cand"] if with_baseline else ["job-cand"],
        captured_rows=captured_rows,
    )
    mlflow_mod = sys.modules["mlflow"]
    mlflow_mod.log_metrics = lambda d, *a, **k: captured_metrics.append(dict(d))
    mlflow_mod.log_dict = lambda d, path, *a, **k: captured_dicts.__setitem__(path, d)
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
            *prices_argv,
        ],
    )
    gate.main()
    return captured_rows[-1], captured_metrics[-1], captured_dicts["gate/report.json"]


def test_cost_basis_prefers_complete_billing_over_price_list(monkeypatch, tmp_path):
    """When billing est_list_cost is complete, billing wins over prices.yaml and card.cost_basis == 'billing'."""
    # Price list would compute (100k*4 + 10k*10)/1e6 = $0.50/trial -> $0.50/pass.
    # Billing reports $1.25/trial -> $1.25/pass. Billing must win!
    specs = [
        {"reward": 1.0, "est_list_cost": 1.25, "input_tokens": 100_000, "output_tokens": 10_000},
        {"reward": 1.0, "est_list_cost": 1.25, "input_tokens": 100_000, "output_tokens": 10_000},
    ]
    row, m, rep = _run_gate_cost(monkeypatch, tmp_path, cand_rows_spec=specs)

    assert row["est_list_cost_per_success"] == pytest.approx(1.25)
    assert m["gate/est_list_cost_per_success"] == pytest.approx(1.25)
    assert row["labels"]["card.cost_basis"] == "billing"
    assert "card.cost_priced" not in row["labels"]
    assert "card.cost_left_out" not in row["labels"]
    assert "card.cost_left_out_reason" not in row["labels"]
    assert "card.price_list_version" not in row["labels"]
    # tokens_per_success and report["summary"] stay untouched.
    assert row["tokens_per_success"] == pytest.approx(110_000.0)
    assert rep["summary"]["cost_per_pass"] == pytest.approx(0.50)
    assert rep["summary"]["cost_priced"] == 2
    assert rep["summary"]["cost_left_out"] == 0


def test_cost_falls_back_to_price_list_when_billing_missing_with_counts(monkeypatch, tmp_path):
    """When billing est_list_cost is NULL, gate falls back to prices.yaml with card.cost_* provenance labels."""
    # (100k*4 + 10k*10)/1e6 = $0.50 per trial; 2 trials, 1 pass -> $1.00 per pass.
    specs = [
        {"reward": 1.0, "est_list_cost": None, "input_tokens": 100_000, "output_tokens": 10_000},
        {"reward": 0.0, "est_list_cost": None, "input_tokens": 100_000, "output_tokens": 10_000},
    ]
    row, m, rep = _run_gate_cost(monkeypatch, tmp_path, cand_rows_spec=specs)

    assert row["est_list_cost_per_success"] == pytest.approx(1.00)
    assert m["gate/est_list_cost_per_success"] == pytest.approx(1.00)
    assert row["labels"]["card.cost_basis"] == "price_list"
    assert row["labels"]["card.cost_priced"] == "2"
    assert row["labels"]["card.cost_left_out"] == "0"
    assert row["labels"]["card.cost_left_out_reason"] == ""
    expected_sha = hashlib.sha256(PRICES_YAML.encode("utf-8")).hexdigest()[:12]
    prices_file = tmp_path / "envs" / "prod" / "prices.yaml"
    expected_mtime = datetime.fromtimestamp(prices_file.stat().st_mtime, tz=timezone.utc).strftime("%Y-%m-%d")
    assert row["labels"]["card.price_list_version"] == f"{expected_sha} mtime={expected_mtime}"
    assert rep["card"]["card.price_list_version"] == f"{expected_sha} mtime={expected_mtime}"
    assert rep["card"]["card.cost_basis"] == "price_list"
    assert row["tokens_per_success"] == pytest.approx(220_000.0)
    assert rep["summary"]["cost"] == pytest.approx(1.00)
    assert rep["summary"]["cost_per_pass"] == pytest.approx(1.00)


def test_cost_price_list_fallback_leaves_out_and_counts_mixed_model_trial(monkeypatch, tmp_path):
    """A mixed-model trial is left out of price_list cost and counted in card.cost_left_out + reason."""
    prices = (
        PRICES_YAML
        + "claude-haiku-5-5:\n"
        + "  input: 0.25\n"
        + "  cache_read: 0.01\n"
        + "  output: 0.50\n"
        + "  kind: fitted\n"
        + "  source: test\n"
    )
    aux_lbl = {"configured_aux_services": "coding_fast"}
    specs = [
        {"reward": 1.0, "est_list_cost": None, "destination_models": ["claude-sonnet-5-5"], "labels": aux_lbl},
        {"reward": 1.0, "est_list_cost": None, "destination_models": ["claude-sonnet-5-5"], "labels": aux_lbl},
        {
            "reward": 1.0,
            "est_list_cost": None,
            "destination_models": ["claude-haiku-5-5", "claude-sonnet-5-5"],
            "own_service_destination_models": ["claude-sonnet-5-5"],
            "other_service_names": ["coding_fast"],
            "labels": aux_lbl,
        },
    ]
    row, m, rep = _run_gate_cost(monkeypatch, tmp_path, cand_rows_spec=specs, prices_yaml=prices)

    # 2 priced passing trials at $0.50 each -> $0.50/pass; 1 mixed-model trial left out.
    assert row["est_list_cost_per_success"] == pytest.approx(0.50)
    assert m["gate/est_list_cost_per_success"] == pytest.approx(0.50)
    assert row["labels"]["card.cost_basis"] == "price_list"
    assert row["labels"]["card.cost_priced"] == "2"
    assert row["labels"]["card.cost_left_out"] == "1"
    assert row["labels"]["card.cost_left_out_reason"] == "mixed models"
    assert rep["summary"]["cost_priced"] == 2
    assert rep["summary"]["cost_left_out"] == 1
    assert rep["summary"]["cost_left_out_reason"] == "mixed models"


def test_cost_unpriced_model_gives_none_never_zero(monkeypatch, tmp_path):
    """When billing is missing and the model has no price in prices.yaml, cost stays NULL (never $0)."""
    specs = [
        {
            "reward": 1.0,
            "est_list_cost": None,
            "destination_models": ["unpriced-model-x"],
            "own_service_destination_models": ["unpriced-model-x"],
        },
        {
            "reward": 1.0,
            "est_list_cost": None,
            "destination_models": ["unpriced-model-x"],
            "own_service_destination_models": ["unpriced-model-x"],
        },
    ]
    row, m, rep = _run_gate_cost(monkeypatch, tmp_path, cand_rows_spec=specs)

    assert row["est_list_cost_per_success"] is None
    assert "gate/est_list_cost_per_success" not in m
    assert "card.cost_basis" not in row["labels"]
    assert "card.cost_priced" not in row["labels"]
    assert "card.price_list_version" not in row["labels"]
    assert rep["summary"]["cost"] is None
    assert rep["summary"]["cost_per_pass"] is None


def test_cost_incomplete_verdict_still_nulls_persisted_column_and_mlflow_metric(monkeypatch, tmp_path):
    """Incomplete suppression (gate.py:766-788) still nulls est_list_cost_per_success even when price_list prices it."""
    specs = [
        {"reward": 1.0, "est_list_cost": None},
        {"reward": 1.0, "est_list_cost": None},
    ]
    row, m, rep = _run_gate_cost(monkeypatch, tmp_path, cand_rows_spec=specs, incomplete=True)

    assert row["verdict"] == "incomplete"
    assert row["est_list_cost_per_success"] is None
    assert row["tokens_per_success"] is None
    assert "gate/est_list_cost_per_success" not in m
    assert "gate/tokens_per_success" not in m
    assert rep["summary"]["cost_per_pass"] == pytest.approx(0.50)


def test_resolve_cost_per_success_unit_edge_cases():
    """Direct unit pin on resolve_cost_per_success: billing vs price_list vs unknown (never $0)."""
    # Partial billing (one None) -> falls back to price_list, not billing.
    val, lbls = gate.resolve_cost_per_success(
        billing_costs=[1.0, None],
        passes=2,
        summary={"cost_per_pass": 0.42, "cost_priced": 2, "cost_left_out": 0, "cost_left_out_reason": ""},
        price_list_version="abcdef012345 as_of=2026-12-09",
    )
    assert val == pytest.approx(0.42)
    assert lbls == {
        "card.cost_basis": "price_list",
        "card.cost_priced": "2",
        "card.cost_left_out": "0",
        "card.cost_left_out_reason": "",
        "card.price_list_version": "abcdef012345 as_of=2026-12-09",
    }

    # Unknown (neither billing nor price_list) -> strictly None, never 0.0.
    val2, lbls2 = gate.resolve_cost_per_success(
        billing_costs=[None, None],
        passes=2,
        summary={"cost_per_pass": None, "cost_priced": 0, "cost_left_out": 0, "cost_left_out_reason": ""},
        price_list_version="abcdef012345 as_of=2026-12-09",
    )
    assert val2 is None
    assert lbls2 == {}


def test_price_list_version_as_of_and_mtime(monkeypatch, tmp_path):
    """card.price_list_version uses sha256[:12] + top-level as_of when present, else UTC mtime; load_prices strips as_of."""
    prices_with_as_of = 'as_of: "2026-12-09"\n' + PRICES_YAML
    expected_sha = hashlib.sha256(prices_with_as_of.encode("utf-8")).hexdigest()[:12]

    specs = [
        {"reward": 1.0, "est_list_cost": None, "input_tokens": 100_000, "output_tokens": 10_000},
        {"reward": 1.0, "est_list_cost": None, "input_tokens": 100_000, "output_tokens": 10_000},
    ]
    row, _, _ = _run_gate_cost(monkeypatch, tmp_path, cand_rows_spec=specs, prices_yaml=prices_with_as_of)
    assert row["labels"]["card.cost_basis"] == "price_list"
    assert row["labels"]["card.price_list_version"] == f"{expected_sha} as_of=2026-12-09"

    # load_prices ignores top-level as_of (does not expose it as a model entry) and rejects invalid as_of.
    p = tmp_path / "envs" / "prod" / "prices.yaml"
    loaded = gate.load_prices(p)
    assert list(loaded.keys()) == ["claude-sonnet-5-5"]

    bad = tmp_path / "bad_prices.yaml"
    bad.write_text('as_of: ""\n' + PRICES_YAML, encoding="utf-8")
    with pytest.raises(ValueError, match="as_of"):
        gate.load_prices(bad)

    # Without as_of, mtime date in UTC is emitted.
    no_as_of = tmp_path / "mtime_prices.yaml"
    no_as_of.write_text(PRICES_YAML, encoding="utf-8")
    ts = datetime(2026, 11, 20, 15, 30, tzinfo=timezone.utc).timestamp()
    os.utime(no_as_of, (ts, ts))
    sha2 = hashlib.sha256(PRICES_YAML.encode("utf-8")).hexdigest()[:12]
    assert gate.price_list_version(no_as_of) == f"{sha2} mtime=2026-11-20"
    assert gate.price_list_version(None) is None
