"""Tests for per-metric paired 95% CIs (gate.py -> cap_evals.harbor_gate_metric_results).

Uses synthetic domain-neutral fixtures (including a structure-prediction toy task with
an Ångström RMSD metric, a [0, 1] TM-score metric, and a gating validity check) —
zero task-specific or customer-specific metric names in gate or schema code.
"""

from __future__ import annotations

import json
import math
import re
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

import gate

REPO = Path(__file__).resolve().parents[3]
EVAL_RESULTS_TF = REPO / "infra" / "terraform" / "workspace" / "eval_results.tf"
DEPLOY_PY = REPO / "ops" / "cap_kit_ops" / "deploy.py"
JOBS_YML = REPO / "bundles" / "evals" / "resources" / "jobs.yml"


def _trial(task_name: str, rewards: dict | None, *, trial_id: str = "t1", run_id: str = "job-1"):
    return SimpleNamespace(
        run_id=run_id,
        trial_id=trial_id,
        task_name=task_name,
        rewards=rewards,
    )


def _structure_declarations(tasks: list[str], *, override: dict[str, dict] | None = None) -> dict[str, dict]:
    """Synthetic non-domain-hardcoded structure-prediction fixture:
    - rmsd_angstrom: continuous, lower_is_better, [0, 20], unit='Å' (unsupported_range for [0,1] interval)
    - tm_score: continuous, higher_is_better, [0, 1], unit=None
    - valid_structure: gating, higher_is_better, [0, 1], unit=None
    """
    base = {
        "rmsd_angstrom": {"kind": "continuous", "direction": "lower_is_better", "range": [0.0, 20.0], "unit": "Å"},
        "tm_score": {"kind": "continuous", "direction": "higher_is_better", "range": [0.0, 1.0], "unit": None},
        "valid_structure": {"kind": "gating", "direction": "higher_is_better", "range": [0.0, 1.0], "unit": None},
    }
    out = {t: {k: dict(v) for k, v in base.items()} for t in tasks}
    for task, patch in (override or {}).items():
        out.setdefault(task, {})
        for k, v in patch.items():
            out[task][k] = dict(v)
    return out


def test_schema_contract_matches_eval_results_tf_deploy_and_jobs():
    tf_text = EVAL_RESULTS_TF.read_text(encoding="utf-8")
    m = re.search(
        r'resource "databricks_sql_table" "harbor_gate_metric_results" \{(.*?)\n\}',
        tf_text,
        re.DOTALL,
    )
    assert m, "harbor_gate_metric_results resource missing from eval_results.tf"
    block = m.group(1)
    tf_cols = re.findall(r'column\s*\{[^}]*?name\s*=\s*"([^"]+)"', block, re.DOTALL)
    assert len(tf_cols) == 26
    assert tuple(tf_cols) == gate.METRIC_RESULT_COLUMNS
    assert '"delta.appendOnly" = "true"' in block
    assert "prevent_destroy = true" in block
    assert "never flipped for lower_is_better" in block
    assert 'resource "databricks_grant" "harbor_gate_metric_results_eval"' in tf_text
    assert 'resource "databricks_grant" "harbor_gate_metric_results_readers"' in tf_text
    assert 'resource "databricks_grant" "harbor_gate_metric_results_approvers"' in tf_text
    assert '"databricks_sql_table.harbor_gate_metric_results"' in DEPLOY_PY.read_text(encoding="utf-8")
    assert "--metric-results-table" in JOBS_YML.read_text(encoding="utf-8")
    assert "${var.catalog}.cap_evals.harbor_gate_metric_results" in JOBS_YML.read_text(encoding="utf-8")


def test_structure_prediction_toy_fixture_all_metric_types_and_interval_parity():
    gated_at = datetime(2026, 12, 9, 4, 0, 0, tzinfo=timezone.utc)
    tasks = ["fold-a", "fold-b", "fold-c", "fold-d"]
    decls = _structure_declarations(tasks)
    cand_tm = {"fold-a": [0.80, 0.90], "fold-b": [0.70, 0.74], "fold-c": [0.60, 0.66], "fold-d": [0.85, 0.95]}
    base_tm = {"fold-a": [0.60, 0.64], "fold-b": [0.55, 0.65], "fold-c": [0.50, 0.50], "fold-d": [0.70, 0.70]}
    cand_rows, base_rows = [], []
    for t in tasks:
        for i in range(2):
            cand_rows.append(
                _trial(
                    t,
                    {
                        "metric.tm_score": cand_tm[t][i],
                        "metric.rmsd_angstrom": 1.8 + 0.1 * i,
                        "metric.valid_structure": 1.0,
                    },
                    trial_id=f"c-{t}-{i}",
                )
            )
            base_rows.append(
                _trial(
                    t,
                    {
                        "metric.tm_score": base_tm[t][i],
                        "metric.rmsd_angstrom": 3.2 + 0.2 * i,
                        "metric.valid_structure": 1.0,
                    },
                    trial_id=f"b-{t}-{i}",
                    run_id="job-0",
                )
            )

    rows = gate.compute_metric_ci_rows(
        run_id="job-1",
        gated_at=gated_at,
        suite_digest="d" * 64,
        cand_rows=cand_rows,
        base_rows=base_rows,
        baseline_run_ids=["job-0"],
        declarations=decls,
        labels={"arm": "cand_v2", "comparison": "job-0"},
    )
    by_name = {r["metric_name"]: r for r in rows}
    assert set(by_name) == {"rmsd_angstrom", "tm_score", "valid_structure"}

    # 1. tm_score: [0, 1] -> exact parity with gate.interval()
    tm = by_name["tm_score"]
    expected_diffs = [sum(cand_tm[t]) / 2 - sum(base_tm[t]) / 2 for t in tasks]
    expected_stats = gate.interval(expected_diffs)
    assert tm["ci_status"] == "ok"
    assert tm["reason"] is None
    assert tm["kind"] == "continuous"
    assert tm["direction"] == "higher_is_better"
    assert tm["range_min"] == 0.0 and tm["range_max"] == 1.0 and tm["unit"] is None
    assert tm["delta"] == pytest.approx(expected_stats["delta"], abs=1e-12)
    assert tm["ci_low"] == pytest.approx(expected_stats["ci_low"], abs=1e-12)
    assert tm["ci_high"] == pytest.approx(expected_stats["ci_high"], abs=1e-12)
    assert tm["se"] == pytest.approx(expected_stats["se"], abs=1e-12)
    assert tm["mde"] == pytest.approx(expected_stats["mde"], abs=1e-12)
    assert tm["n_tasks"] == 4 and tm["cand_tasks"] == 4 and tm["cand_trials"] == 8 and tm["baseline_trials"] == 8
    assert tm["k_min"] == 2
    assert tm["gated_at"] is gated_at
    assert tm["labels"] == {"arm": "cand_v2", "comparison": "job-0"}

    # 2. rmsd_angstrom: [0, 20] in Å -> unsupported_range with NULL effects (interval() untouched)
    rmsd = by_name["rmsd_angstrom"]
    assert rmsd["ci_status"] == "unsupported_range"
    assert rmsd["unit"] == "Å"
    assert rmsd["direction"] == "lower_is_better"
    assert rmsd["range_min"] == 0.0 and rmsd["range_max"] == 20.0
    assert rmsd["metric_spec_sha256"] == gate.canonical_metric_spec_sha256("rmsd_angstrom", decls["fold-a"]["rmsd_angstrom"])
    for col in ("arm_mean", "baseline_mean", "delta", "ci_low", "ci_high", "se", "mde"):
        assert rmsd[col] is None, col

    # 3. valid_structure: all 1.0 vs 1.0 -> zero_variance_tie (NO AM-GM!)
    vs = by_name["valid_structure"]
    assert vs["ci_status"] == "zero_variance_tie"
    assert vs["arm_mean"] == 1.0 and vs["baseline_mean"] == 1.0 and vs["delta"] == 0.0
    assert vs["se"] == 0.0 and vs["mde"] == 0.0
    assert vs["ci_low"] is None and vs["ci_high"] is None


def test_lower_is_better_on_unit_interval_keeps_raw_unflipped_delta():
    gated_at = datetime(2026, 12, 9, 4, 0, 0, tzinfo=timezone.utc)
    tasks = ["t1", "t2", "t3"]
    decls = {t: {"clash_rate": {"kind": "side", "direction": "lower_is_better", "range": [0.0, 1.0], "unit": None}} for t in tasks}
    cand = [_trial("t1", {"metric.clash_rate": 0.10}), _trial("t2", {"metric.clash_rate": 0.15}), _trial("t3", {"metric.clash_rate": 0.20})]
    base = [_trial("t1", {"metric.clash_rate": 0.40}), _trial("t2", {"metric.clash_rate": 0.35}), _trial("t3", {"metric.clash_rate": 0.50})]

    [row] = gate.compute_metric_ci_rows(
        run_id="job-2",
        gated_at=gated_at,
        suite_digest=None,
        cand_rows=cand,
        base_rows=base,
        baseline_run_ids=["job-1"],
        declarations=decls,
    )
    assert row["ci_status"] == "ok"
    assert row["direction"] == "lower_is_better"
    # cand - base = (-0.30, -0.20, -0.30) -> mean -0.2666..., NEVER flipped to positive!
    assert row["delta"] < 0
    assert row["delta"] == pytest.approx((0.15 - 0.4166666666666667), abs=1e-9)
    assert row["ci_low"] < row["ci_high"] < 0


def test_strict_counting_rule_excludes_missing_keys_never_zero():
    """M17 Rule 4: a trial counts for metric.<name> ONLY if rewards holds metric.<name>."""
    gated_at = datetime(2026, 12, 9, 4, 0, 0, tzinfo=timezone.utc)
    cand = [
        _trial("t1", {"metric.alpha": 0.8}, trial_id="c1"),
        _trial("t1", {"metric.alpha": 1.0}, trial_id="c2"),
        _trial("t1", {"other": 1.0}, trial_id="c3"),  # missing metric.alpha -> excluded, NOT 0!
        _trial("t2", {"metric.alpha": 0.6}, trial_id="c4"),
        _trial("t3", {"metric.other_only": 1.0}, trial_id="c5"),  # t3 has NO metric.alpha at all!
    ]
    base = [
        _trial("t1", {"metric.alpha": 0.4}, trial_id="b1"),
        _trial("t1", {}, trial_id="b2"),  # missing -> excluded, NOT 0!
        _trial("t2", {"metric.alpha": 0.2}, trial_id="b3"),
        _trial("t2", {"metric.alpha": 0.4}, trial_id="b4"),
    ]
    rows = gate.compute_metric_ci_rows(
        run_id="job-3",
        gated_at=gated_at,
        suite_digest="s1",
        cand_rows=cand,
        base_rows=base,
        baseline_run_ids=["job-0"],
    )
    by_name = {r["metric_name"]: r for r in rows}
    alpha = by_name["alpha"]
    assert alpha["ci_status"] == "ok"
    assert alpha["cand_tasks"] == 2  # t1 and t2 only (NOT t3)
    assert alpha["n_tasks"] == 2
    assert alpha["cand_trials"] == 3  # c1, c2, c4 only (c3 excluded!)
    assert alpha["baseline_trials"] == 3  # b1, b3, b4 only (b2 excluded!)
    assert alpha["k_min"] == 1  # min(min(2,1), min(1,2)) == 1
    # Mean of t1 cand is (0.8+1.0)/2 = 0.9 (NOT (0.8+1.0+0)/3 = 0.6!), t2 cand is 0.6 -> arm_mean = 0.75
    assert alpha["arm_mean"] == pytest.approx(0.75, abs=1e-12)
    # Mean of t1 base is 0.4 (NOT 0.2!), t2 base is 0.3 -> baseline_mean = 0.35
    assert alpha["baseline_mean"] == pytest.approx(0.35, abs=1e-12)
    assert alpha["delta"] == pytest.approx(0.40, abs=1e-12)

    # other_only appears only on t3 in cand, 0 in base -> no_baseline (still written, never omitted!)
    other = by_name["other_only"]
    assert other["ci_status"] == "no_baseline"
    assert other["cand_tasks"] == 1 and other["n_tasks"] == 0 and other["cand_trials"] == 1 and other["baseline_trials"] == 0
    assert other["arm_mean"] == 1.0 and other["baseline_mean"] is None and other["delta"] is None


@pytest.mark.parametrize("reason", ["canary", "hack", "incomplete"])
def test_suppression_always_writes_row_with_null_effects(reason: str):
    gated_at = datetime(2026, 12, 9, 4, 0, 0, tzinfo=timezone.utc)
    cand = [_trial("t1", {"metric.score": 0.9}), _trial("t2", {"metric.score": 0.8})]
    base = [_trial("t1", {"metric.score": 0.5}), _trial("t2", {"metric.score": 0.4})]
    [row] = gate.compute_metric_ci_rows(
        run_id="job-sup",
        gated_at=gated_at,
        suite_digest="dig",
        cand_rows=cand,
        base_rows=base,
        baseline_run_ids=["job-0"],
        suppressed_reason=reason,
    )
    assert row["ci_status"] == "suppressed"
    assert row["reason"] == reason
    for col in ("arm_mean", "baseline_mean", "delta", "ci_low", "ci_high", "se", "mde"):
        assert row[col] is None


@pytest.mark.parametrize(
    "field,val_a,val_b",
    [
        ("kind", "gating", "side"),
        ("direction", "higher_is_better", "lower_is_better"),
        ("range", [0.0, 1.0], [0.0, 10.0]),
        ("unit", None, "ms"),
    ],
)
def test_mixed_declaration_fires_on_any_declaration_disagreement(field: str, val_a, val_b):
    gated_at = datetime(2026, 12, 9, 4, 0, 0, tzinfo=timezone.utc)
    base_decl = {"kind": "continuous", "direction": "higher_is_better", "range": [0.0, 1.0], "unit": None}
    d1 = {**base_decl, field: val_a}
    d2 = {**base_decl, field: val_b}
    decls = {"t1": {"m": d1}, "t2": {"m": d2}}
    cand = [_trial("t1", {"metric.m": 0.8}), _trial("t2", {"metric.m": 0.7})]
    base = [_trial("t1", {"metric.m": 0.5}), _trial("t2", {"metric.m": 0.5})]

    [row] = gate.compute_metric_ci_rows(
        run_id="job-mix",
        gated_at=gated_at,
        suite_digest="dig",
        cand_rows=cand,
        base_rows=base,
        baseline_run_ids=["job-0"],
        declarations=decls,
    )
    assert row["ci_status"] == "mixed_declaration"
    assert row["reason"]
    for col in ("kind", "direction", "range_min", "range_max", "unit", "metric_spec_sha256",
                "arm_mean", "baseline_mean", "delta", "ci_low", "ci_high", "se", "mde"):
        assert row[col] is None, col


def test_single_task_and_out_of_range_statuses():
    gated_at = datetime(2026, 12, 9, 4, 0, 0, tzinfo=timezone.utc)
    # Single task -> delta present, CI bounds NULL
    [st] = gate.compute_metric_ci_rows(
        run_id="job-st",
        gated_at=gated_at,
        suite_digest="dig",
        cand_rows=[_trial("only-one", {"metric.x": 0.8}), _trial("only-one", {"metric.x": 0.6})],
        base_rows=[_trial("only-one", {"metric.x": 0.4}), _trial("only-one", {"metric.x": 0.5})],
        baseline_run_ids=["job-0"],
    )
    assert st["ci_status"] == "single_task"
    assert st["n_tasks"] == 1 and st["k_min"] == 2
    assert st["arm_mean"] == pytest.approx(0.7) and st["baseline_mean"] == pytest.approx(0.45)
    assert st["delta"] == pytest.approx(0.25)
    assert st["ci_low"] is None and st["ci_high"] is None and st["se"] is None and st["mde"] is None

    # Out of range (including NaN and value > range_max on non-[0,1] range)
    for bad_val, rng in ((1.05, [0.0, 1.0]), (-0.01, [0.0, 1.0]), (math.nan, [0.0, 1.0]), (25.0, [0.0, 20.0])):
        decls = {"t1": {"m": {"kind": "continuous", "direction": "higher_is_better", "range": rng, "unit": None}}}
        [oor] = gate.compute_metric_ci_rows(
            run_id="job-oor",
            gated_at=gated_at,
            suite_digest="dig",
            cand_rows=[_trial("t1", {"metric.m": bad_val})],
            base_rows=[_trial("t1", {"metric.m": 0.5})],
            baseline_run_ids=["job-0"],
            declarations=decls,
        )
        assert oor["ci_status"] == "out_of_range"
        for col in ("arm_mean", "baseline_mean", "delta", "ci_low", "ci_high", "se", "mde"):
            assert oor[col] is None


def test_unit_validation_and_spec_sha_folding():
    assert gate.validate_metric_unit(None) is None
    assert gate.validate_metric_unit("Å") == "Å"
    assert gate.validate_metric_unit("1234567890123456") == "1234567890123456"
    for bad in ("", "   ", "12345678901234567", "ms\x07", "Å\u200b", "pct\u202e", 42):
        with pytest.raises(ValueError):
            gate.validate_metric_unit(bad)
    sha_none = gate.canonical_metric_spec_sha256("rmsd", {"kind": "continuous", "direction": "lower_is_better", "range": [0, 20], "unit": None})
    sha_ang = gate.canonical_metric_spec_sha256("rmsd", {"kind": "continuous", "direction": "lower_is_better", "range": [0, 20], "unit": "Å"})
    assert sha_none != sha_ang


def test_load_suite_metric_declarations_v1_and_v2(tmp_path: Path):
    t1 = tmp_path / "tasks" / "t1"
    (t1 / "tests").mkdir(parents=True)
    (t1 / "task.toml").write_text('[task]\nname = "fold-v2"\n', encoding="utf-8")
    (t1 / "tests" / "metrics.json").write_text(
        json.dumps({
            "schema_version": 2,
            "rmsd_angstrom": {"kind": "continuous", "direction": "lower_is_better", "range": [0, 20], "unit": "Å", "tests": ["t"]},
            "tm_score": {"kind": "continuous", "direction": "higher_is_better", "range": [0, 1], "tests": ["t"]},
        }),
        encoding="utf-8",
    )
    t2 = tmp_path / "tasks" / "t2"
    (t2 / "tests").mkdir(parents=True)
    (t2 / "tests" / "metrics.json").write_text(
        json.dumps({"legacy_check": {"description": "v1 metric", "tests": ["t"]}}),
        encoding="utf-8",
    )
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "demo.yaml").write_text(
        'tasks:\n  - path: "tasks/t1"\n  - path: "tasks/t2"\n',
        encoding="utf-8",
    )
    decls = gate.load_suite_metric_declarations(str(tmp_path), "suites/demo.yaml")
    assert decls["fold-v2"]["rmsd_angstrom"] == {
        "kind": "continuous", "direction": "lower_is_better", "range_min": 0.0, "range_max": 20.0, "unit": "Å",
    }
    assert decls["fold-v2"]["tm_score"]["unit"] is None
    assert decls["t2"]["legacy_check"] == {
        "kind": "gating", "direction": "higher_is_better", "range_min": 0.0, "range_max": 1.0, "unit": None,
    }


def test_writer_refuses_unknown_keys_bad_status_bad_unit_and_preserves_write_order():
    written: list[tuple[str, list[tuple]]] = []

    class FakeSchema:
        def __init__(self, cols):
            self._cols = cols

        def fieldNames(self):
            return list(self._cols)

    class FakeWriter:
        def __init__(self, rows):
            self._rows = rows

        def mode(self, m):
            assert m == "append"
            return self

        def saveAsTable(self, table):
            written.append((table, list(self._rows)))

    class FakeDF:
        def __init__(self, rows):
            self.write = FakeWriter(rows)

    class FakeSpark:
        def table(self, _name):
            return SimpleNamespace(schema=FakeSchema(gate.METRIC_RESULT_COLUMNS))

        def createDataFrame(self, rows, _schema):
            return FakeDF(rows)

    gated_at = datetime(2026, 12, 9, 4, 0, 0, tzinfo=timezone.utc)
    good_rows = gate.compute_metric_ci_rows(
        run_id="job-w1",
        gated_at=gated_at,
        suite_digest="dig",
        cand_rows=[_trial("t1", {"metric.m": 0.9}), _trial("t2", {"metric.m": 0.8})],
        base_rows=[_trial("t1", {"metric.m": 0.5}), _trial("t2", {"metric.m": 0.6})],
        baseline_run_ids=["job-0"],
    )
    assert gate.write_metric_ci_rows(FakeSpark(), "cat.cap_evals.harbor_gate_metric_results", good_rows) == 1
    assert len(written) == 1 and written[0][0] == "cat.cap_evals.harbor_gate_metric_results"

    # Refuse unknown column
    with pytest.raises(ValueError, match="unknown column"):
        gate.write_metric_ci_rows(FakeSpark(), "cat.cap_evals.harbor_gate_metric_results", [{**good_rows[0], "bogus": 1}])
    # Refuse unknown ci_status
    with pytest.raises(ValueError, match="invalid ci_status"):
        gate.write_metric_ci_rows(FakeSpark(), "cat.cap_evals.harbor_gate_metric_results", [{**good_rows[0], "ci_status": "made_up"}])
    # Refuse illegal unit
    with pytest.raises(ValueError, match="metric unit"):
        gate.write_metric_ci_rows(FakeSpark(), "cat.cap_evals.harbor_gate_metric_results", [{**good_rows[0], "unit": "x" * 17}])


def test_end_to_end_gate_main_write_order_same_gated_at_print_only_and_abort_on_gate_write_failure(monkeypatch, tmp_path):
    """End-to-end through gate.main():
    1. --print-only writes ZERO rows and prints metric_cis in JSON output;
    2. Write mode appends harbor_gate_results FIRST and harbor_gate_metric_results SECOND with the exact same gated_at;
    3. If harbor_gate_results write raises, harbor_gate_metric_results receives ZERO writes.
    """
    import sys
    import types

    from test_gate import Frame, RESULTS_COLUMNS, fake_gate_env, trial, usage_row

    code_dir = tmp_path / "code"
    for name in ("t1", "t2", "t3"):
        tdir = code_dir / "tasks" / name / "tests"
        tdir.mkdir(parents=True)
        (code_dir / "tasks" / name / "task.toml").write_text(f'[task]\nname = "{name}"\n', encoding="utf-8")
        (tdir / "metrics.json").write_text(
            json.dumps({
                "schema_version": 2,
                "rmsd_angstrom": {"kind": "continuous", "direction": "lower_is_better", "range": [0.0, 20.0], "unit": "Å", "tests": ["x"]},
                "tm_score": {"kind": "continuous", "direction": "higher_is_better", "range": [0.0, 1.0], "tests": ["x"]},
            }),
            encoding="utf-8",
        )
    (code_dir / "suites").mkdir(parents=True)
    (code_dir / "suites" / "fold.yaml").write_text(
        'tasks:\n  - path: "tasks/t1"\n  - path: "tasks/t2"\n  - path: "tasks/t3"\n',
        encoding="utf-8",
    )

    def make_rows(run_id: str, tm_vals: dict[str, float], rmsd_vals: dict[str, float], arm: str):
        labels = {"harbor_version": "0.26.0", "comparison": "job-base", "arm": arm}
        u_rows, t_rows = [], []
        for task in ("t1", "t2", "t3"):
            for j in range(2):
                rewards = {"metric.tm_score": tm_vals[task], "metric.rmsd_angstrom": rmsd_vals[task], "integrity": 1.0}
                u = {**usage_row(run_id, f"{task}__{j}", task, 1.0), "suite": "suites/fold.yaml", "labels": labels, "rewards": rewards}
                u_rows.append(u)
                t_rows.append({
                    **trial(run_id, task),
                    "trial_id": u["trial_id"],
                    "reward": 1.0,
                    "suite": "suites/fold.yaml",
                    "labels": labels,
                    "rewards": rewards,
                    "initial_context_tokens": 50,
                    **{c: 0 for c in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
                })
        return u_rows, t_rows

    base_u, base_t = make_rows("job-base", {"t1": 0.50, "t2": 0.60, "t3": 0.55}, {"t1": 3.0, "t2": 3.5, "t3": 3.2}, "current")
    cand_u, cand_t = make_rows("job-cand", {"t1": 0.80, "t2": 0.70, "t3": 0.75}, {"t1": 1.5, "t2": 2.0, "t3": 1.8}, "cand_v2")

    def run_gate(*, print_only: bool, fail_results_write: bool = False):
        table_writes: list[tuple[str, list[dict]]] = []
        tables = {"v": base_u + cand_u, "t": base_t + cand_t, "r": [], "mr": []}
        fake_gate_env(monkeypatch, tables, logged_runs=["job-cand"])
        import pyspark.sql as psql

        spark = psql.SparkSession.builder.getOrCreate()
        orig_table = spark.table

        def patched_table(name):
            if name == "mr":
                return Frame(tables["mr"], list(gate.METRIC_RESULT_COLUMNS))
            if name == "r":
                return Frame(tables["r"], RESULTS_COLUMNS)
            return orig_table(name)

        def patched_create(data=None, schema=None, *args, **kwargs):
            names = schema.fieldNames()
            rows_dicts = [dict(zip(names, r)) for r in (data or [])]

            def save(tname):
                if fail_results_write and tname == "r":
                    raise RuntimeError("simulated gate results write failure")
                table_writes.append((tname, rows_dicts))

            return types.SimpleNamespace(
                write=types.SimpleNamespace(mode=lambda m: types.SimpleNamespace(saveAsTable=save))
            )

        spark.table = patched_table
        spark.createDataFrame = patched_create

        argv = [
            "gate.py",
            "--run-id", "job-cand",
            "--trials-table", "t",
            "--usage-view", "v",
            "--results-table", "r",
            "--metric-results-table", "mr",
            "--experiment", "e",
            "--code-dir", str(code_dir),
            "--attempts", "2",
            "--baseline-run-ids", "job-base",
        ]
        if print_only:
            argv.append("--print-only")
        monkeypatch.setattr(sys, "argv", argv)
        gate.main()
        return table_writes

    # 1. Print-only writes NOTHING
    assert run_gate(print_only=True) == []

    # 2. Write mode writes r FIRST, then mr SECOND with the exact same gated_at datetime object
    writes = run_gate(print_only=False)
    assert [t for t, _ in writes] == ["r", "mr"]
    gate_row = writes[0][1][0]
    metric_rows = {r["metric_name"]: r for r in writes[1][1]}
    assert set(metric_rows) == {"rmsd_angstrom", "tm_score"}
    assert metric_rows["tm_score"]["gated_at"] is gate_row["gated_at"]
    assert metric_rows["rmsd_angstrom"]["gated_at"] is gate_row["gated_at"]
    assert metric_rows["tm_score"]["ci_status"] == "ok"
    assert metric_rows["rmsd_angstrom"]["ci_status"] == "unsupported_range"
    assert metric_rows["rmsd_angstrom"]["unit"] == "Å"
    assert metric_rows["tm_score"]["labels"] == {"arm": "cand_v2", "comparison": "job-base"}

    # 3. Failing r write aborts before mr is written
    with pytest.raises(RuntimeError, match="simulated gate results write failure"):
        run_gate(print_only=False, fail_results_write=True)

