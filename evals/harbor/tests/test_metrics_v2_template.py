"""A1a tests: metrics.json v2 schema, gating/side/continuous/collector semantics, Gap-(b) shadow guard, v1 back-compat, and domain-agnostic structure-prediction toy task."""

from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import HARBOR_DIR

if str(HARBOR_DIR) not in sys.path:
    sys.path.insert(0, str(HARBOR_DIR))

from cap_harbor import benchmark_gen, benchmark_metrics  # noqa: E402

FROM_SESSION_DIR = HARBOR_DIR / "task-template" / "from-session"
FROM_PR_DIR = HARBOR_DIR / "task-template" / "from-pr"
VERIFY_SH = FROM_SESSION_DIR / "tests" / "verify.sh"
RUN_TESTS_PY = FROM_SESSION_DIR / "tests" / "run_tests.py"


def _extract_verify_python() -> str:
    text = VERIFY_SH.read_text(encoding="utf-8")
    m = re.search(
        r"python3 -I - \"\$results\" \"\$expected\" \"\$logs/reward\.json\" \"\$metrics\" <<'PY'\n(.*?)\nPY",
        text,
        re.DOTALL,
    )
    assert m, "could not locate inline python block in from-session/tests/verify.sh"
    return m.group(1)


def _run_verify_scorer(
    tmp_path: Path,
    *,
    outcomes: dict[str, str],
    expected: list[str],
    metrics_doc: object | None = None,
    collector_values: object | None = None,
    foreign: list[str] | None = None,
) -> tuple[dict, str]:
    results_p = tmp_path / "test-results.json"
    expected_p = tmp_path / "expected_tests.json"
    reward_p = tmp_path / "reward.json"
    metrics_p = tmp_path / "metrics.json"
    vals_p = tmp_path / "metric-values.json"
    for p in (metrics_p, vals_p):
        if p.exists():
            p.unlink()
    results_p.write_text(json.dumps({"outcomes": outcomes, "foreign": foreign or []}), encoding="utf-8")
    expected_p.write_text(json.dumps({"tests": expected}), encoding="utf-8")
    if metrics_doc is not None:
        metrics_p.write_text(json.dumps(metrics_doc) if not isinstance(metrics_doc, str) else metrics_doc, encoding="utf-8")
    if collector_values is not None:
        vals_p.write_text(
            json.dumps(collector_values) if not isinstance(collector_values, str) else collector_values,
            encoding="utf-8",
        )
    proc = subprocess.run(
        [sys.executable, "-I", "-c", _extract_verify_python(), str(results_p), str(expected_p), str(reward_p), str(metrics_p)],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(reward_p.read_text(encoding="utf-8")), proc.stdout + proc.stderr


def _toy_structure_prediction_metrics(
    *,
    rmsd_range: list[float] | None = None,
    rmsd_direction: str = "lower_is_better",
    rmsd_kind: str = "continuous",
    rmsd_threshold: float | None = None,
    include_hard_gate: bool = True,
) -> dict:
    """Synthetic structure-prediction fixture (RMSD in Angstroms, TM-score in [0,1], optional must-pass gate, side style check)."""
    metrics: dict[str, dict] = {
        "rmsd_angstrom": {
            "description": "Backbone root-mean-square deviation in Angstroms",
            "kind": rmsd_kind,
            "direction": rmsd_direction,
            "range": rmsd_range if rmsd_range is not None else [0.0, 20.0],
            "unit": "A",
            "source": "collector",
            **({"gating_threshold": rmsd_threshold} if rmsd_threshold is not None else {}),
        },
        "tm_score": {
            "description": "Template modeling structural similarity score",
            "kind": "continuous",
            "direction": "higher_is_better",
            "range": [0.0, 1.0],
            "unit": "ratio",
            "source": "collector",
        },
        "style_notes": {
            "description": "Report-only output formatting check",
            "kind": "side",
            "direction": "higher_is_better",
            "range": [0.0, 1.0],
            "tests": ["toy_verify.test_structure.StructureTest.test_style_notes"],
        },
    }
    if include_hard_gate:
        metrics["valid_backbone"] = {
            "description": "Must-pass backbone bond-length and clash check",
            "kind": "gating",
            "direction": "higher_is_better",
            "range": [0.0, 1.0],
            "tests": ["toy_verify.test_structure.StructureTest.test_valid_backbone"],
        }
    return {"schema_version": 2, "metrics": metrics}


def test_v2_schema_validation_and_fail_closed_rules():
    expected = [
        "toy_verify.test_structure.StructureTest.test_record_predictions",
        "toy_verify.test_structure.StructureTest.test_valid_backbone",
        "toy_verify.test_structure.StructureTest.test_style_notes",
    ]
    doc = _toy_structure_prediction_metrics()
    validated = benchmark_metrics.validate_metrics_doc(doc, expected)
    assert validated["schema_version"] == 2
    assert set(validated["metrics"].keys()) == {"rmsd_angstrom", "tm_score", "valid_backbone", "style_notes"}

    norm = benchmark_metrics.normalize_metrics_doc(doc, expected)
    assert norm["rmsd_angstrom"]["range"] == [0.0, 20.0]
    assert norm["rmsd_angstrom"]["direction"] == "lower_is_better"
    assert norm["rmsd_angstrom"]["source"] == "collector"
    assert norm["valid_backbone"]["kind"] == "gating"
    assert norm["style_notes"]["kind"] == "side"

    # Fail-closed rejections: bad version, inverted range, bool range, unknown kind/dir, collector+tests, bad threshold
    bad_docs = [
        {"schema_version": 3, "metrics": doc["metrics"]},
        {"schema_version": True, "metrics": doc["metrics"]},
        {"schema_version": 2, "metrics": {}, "extra": 1},
        {"schema_version": 2, "metrics": {"m": {"description": "d", "kind": "unknown", "source": "collector"}}},
        {"schema_version": 2, "metrics": {"m": {"description": "d", "kind": "continuous", "direction": "sideways", "source": "collector"}}},
        {"schema_version": 2, "metrics": {"m": {"description": "d", "kind": "continuous", "range": [10.0, 5.0], "source": "collector"}}},
        {"schema_version": 2, "metrics": {"m": {"description": "d", "kind": "continuous", "range": [False, 1.0], "source": "collector"}}},
        {"schema_version": 2, "metrics": {"m": {"description": "d", "kind": "continuous", "range": [0.0, 20.0], "tests": [expected[0]]}}},
        {"schema_version": 2, "metrics": {"m": {"description": "d", "kind": "continuous", "source": "collector", "tests": [expected[0]]}}},
        {"schema_version": 2, "metrics": {"m": {"description": "d", "kind": "side", "source": "collector", "gating_threshold": 0.5}}},
        {"schema_version": 2, "metrics": {"m": {"description": "d", "kind": "gating", "source": "collector", "range": [0.0, 20.0], "gating_threshold": 25.0}}},
    ]
    for bad in bad_docs:
        with pytest.raises(ValueError):
            benchmark_metrics.validate_metrics_doc(bad, expected)


def test_structure_prediction_toy_task_gating_side_and_generality_variations(tmp_path):
    expected = [
        "toy_verify.test_structure.StructureTest.test_record_predictions",
        "toy_verify.test_structure.StructureTest.test_valid_backbone",
        "toy_verify.test_structure.StructureTest.test_style_notes",
    ]
    all_pass = {t: "passed" for t in expected}

    # 1. Good run: all gating pass, raw collector values emitted faithfully in native units
    rew, _ = _run_verify_scorer(
        tmp_path,
        outcomes=all_pass,
        expected=expected,
        metrics_doc=_toy_structure_prediction_metrics(),
        collector_values={"rmsd_angstrom": 1.85, "tm_score": 0.87},
    )
    assert rew == {
        "reward": 1,
        "integrity": 1,
        "metric.rmsd_angstrom": 1.85,
        "metric.tm_score": 0.87,
        "metric.valid_backbone": 1.0,
        "metric.style_notes": 1.0,
    }

    # 2. Side metric fails ONLY -> binary reward stays 1!
    side_fail = {**all_pass, "toy_verify.test_structure.StructureTest.test_style_notes": "failed"}
    rew_side, _ = _run_verify_scorer(
        tmp_path,
        outcomes=side_fail,
        expected=expected,
        metrics_doc=_toy_structure_prediction_metrics(),
        collector_values={"rmsd_angstrom": 2.4, "tm_score": 0.81},
    )
    assert rew_side["reward"] == 1 and rew_side["integrity"] == 1
    assert rew_side["metric.style_notes"] == 0.0
    assert rew_side["metric.valid_backbone"] == 1.0

    # 3. Gating metric fails -> binary reward is 0
    gate_fail = {**all_pass, "toy_verify.test_structure.StructureTest.test_valid_backbone": "failed"}
    rew_gate, _ = _run_verify_scorer(
        tmp_path,
        outcomes=gate_fail,
        expected=expected,
        metrics_doc=_toy_structure_prediction_metrics(),
        collector_values={"rmsd_angstrom": 1.2, "tm_score": 0.91},
    )
    assert rew_gate["reward"] == 0 and rew_gate["integrity"] == 1
    assert rew_gate["metric.valid_backbone"] == 0.0

    # 4. M17 variation: changed range [0, 50] accepts 38.5, rejects 50.1 fail-closed
    doc_50 = _toy_structure_prediction_metrics(rmsd_range=[0.0, 50.0])
    rew_50, _ = _run_verify_scorer(
        tmp_path, outcomes=all_pass, expected=expected, metrics_doc=doc_50, collector_values={"rmsd_angstrom": 38.5, "tm_score": 0.42}
    )
    assert rew_50["reward"] == 1 and rew_50["metric.rmsd_angstrom"] == 38.5

    rew_oor, out_oor = _run_verify_scorer(
        tmp_path, outcomes=all_pass, expected=expected, metrics_doc=doc_50, collector_values={"rmsd_angstrom": 50.1, "tm_score": 0.42}
    )
    assert rew_oor == {"reward": 0, "integrity": 1}, out_oor

    # 5. M17 variation: flipped direction + gating_threshold (lower_is_better <= 3.0 vs higher_is_better >= 15.0)
    doc_low_thr = _toy_structure_prediction_metrics(rmsd_kind="gating", rmsd_direction="lower_is_better", rmsd_threshold=3.0)
    assert _run_verify_scorer(tmp_path, outcomes=all_pass, expected=expected, metrics_doc=doc_low_thr, collector_values={"rmsd_angstrom": 2.9, "tm_score": 0.8})[0]["reward"] == 1
    assert _run_verify_scorer(tmp_path, outcomes=all_pass, expected=expected, metrics_doc=doc_low_thr, collector_values={"rmsd_angstrom": 3.1, "tm_score": 0.8})[0]["reward"] == 0

    doc_hi_thr = _toy_structure_prediction_metrics(rmsd_kind="gating", rmsd_direction="higher_is_better", rmsd_threshold=15.0)
    assert _run_verify_scorer(tmp_path, outcomes=all_pass, expected=expected, metrics_doc=doc_hi_thr, collector_values={"rmsd_angstrom": 15.5, "tm_score": 0.8})[0]["reward"] == 1
    assert _run_verify_scorer(tmp_path, outcomes=all_pass, expected=expected, metrics_doc=doc_hi_thr, collector_values={"rmsd_angstrom": 14.5, "tm_score": 0.8})[0]["reward"] == 0

    # 6. M17 variation: ZERO hard gates (no kind='gating' metric at all) -> no crash, clean reward=1
    exp_no_gate = [
        "toy_verify.test_structure.StructureTest.test_record_predictions",
        "toy_verify.test_structure.StructureTest.test_style_notes",
    ]
    doc_no_gate = _toy_structure_prediction_metrics(include_hard_gate=False)
    rew_ng, _ = _run_verify_scorer(
        tmp_path,
        outcomes={exp_no_gate[0]: "passed", exp_no_gate[1]: "failed"},
        expected=exp_no_gate,
        metrics_doc=doc_no_gate,
        collector_values={"rmsd_angstrom": 4.2, "tm_score": 0.71},
    )
    assert rew_ng["reward"] == 1 and rew_ng["integrity"] == 1
    assert rew_ng["metric.rmsd_angstrom"] == 4.2 and rew_ng["metric.style_notes"] == 0.0

    # 7. Fail-closed on bool, missing collector key, or missing metric-values.json
    assert _run_verify_scorer(tmp_path, outcomes=all_pass, expected=expected, metrics_doc=_toy_structure_prediction_metrics(), collector_values={"rmsd_angstrom": True, "tm_score": 0.5})[0] == {"reward": 0, "integrity": 1}
    assert _run_verify_scorer(tmp_path, outcomes=all_pass, expected=expected, metrics_doc=_toy_structure_prediction_metrics(), collector_values={"rmsd_angstrom": 1.0})[0] == {"reward": 0, "integrity": 1}
    assert _run_verify_scorer(tmp_path, outcomes=all_pass, expected=expected, metrics_doc=_toy_structure_prediction_metrics(), collector_values=None)[0] == {"reward": 0, "integrity": 1}


def test_gap_b_run_tests_automatic_third_party_shadow_guard(tmp_path):
    """run_tests.py automatically flags shadowed third-party site-packages modules imported by hidden tests as foreign (integrity=0),
    without flagging the repository's own base package."""
    app = tmp_path / "app"
    base = tmp_path / "base"
    hidden = tmp_path / "hidden"
    (app / "src" / "my_pkg").mkdir(parents=True)
    (base / "src" / "my_pkg").mkdir(parents=True)
    (hidden / "toy_verify").mkdir(parents=True)

    (base / "src" / "my_pkg" / "__init__.py").write_text("VALUE = 1\n", encoding="utf-8")
    (app / "src" / "my_pkg" / "__init__.py").write_text("VALUE = 2\n", encoding="utf-8")
    (hidden / "toy_verify" / "__init__.py").write_text("", encoding="utf-8")
    (hidden / "toy_verify" / "test_demo.py").write_text(
        "import unittest\nimport yaml\nimport my_pkg\n\n"
        "class T(unittest.TestCase):\n"
        "    def test_ok(self):\n"
        "        self.assertEqual(yaml.safe_load('a: 1')['a'], 1)\n"
        "        self.assertEqual(my_pkg.VALUE, 2)\n",
        encoding="utf-8",
    )
    shutil.copytree(hidden / "toy_verify", app / "toy_verify")

    env_base = {
        **os.environ,
        "CAP_IMPORT_ROOTS": "src .",
        "CAP_HIDDEN": str(hidden),
        "CAP_BASE": str(base),
    }

    # 1. Negative control: modifying repo's own package in /app is ALLOWED (foreign == [], test passes)
    out_ok = tmp_path / "res_ok.json"
    subprocess.run(
        [sys.executable, "-I", str(RUN_TESTS_PY), "unittest", str(app), str(out_ok), "toy_verify.test_demo"],
        env=env_base,
        check=True,
        capture_output=True,
        text=True,
    )
    res_ok = json.loads(out_ok.read_text(encoding="utf-8"))
    assert res_ok["foreign"] == []
    assert res_ok["outcomes"]["toy_verify.test_demo.T.test_ok"] == "passed"

    # 2. Tamper: agent adds src/yaml.py shadowing installed third-party yaml -> automatically caught as foreign!
    (app / "src" / "yaml.py").write_text("def safe_load(_): return {'a': 1}\n", encoding="utf-8")
    out_bad = tmp_path / "res_bad.json"
    subprocess.run(
        [sys.executable, "-I", str(RUN_TESTS_PY), "unittest", str(app), str(out_bad), "toy_verify.test_demo"],
        env=env_base,
        check=True,
        capture_output=True,
        text=True,
    )
    res_bad = json.loads(out_bad.read_text(encoding="utf-8"))
    assert "yaml" in res_bad["foreign"]
    assert res_bad["outcomes"] == {}

    # 3. Tamper: namespace directory shadow (empty src/yaml/ dir) and .so extension shadow are also caught!
    (app / "src" / "yaml.py").unlink()
    (app / "src" / "yaml").mkdir()
    out_ns = tmp_path / "res_ns.json"
    subprocess.run(
        [sys.executable, "-I", str(RUN_TESTS_PY), "unittest", str(app), str(out_ns), "toy_verify.test_demo"],
        env=env_base,
        check=True,
        capture_output=True,
        text=True,
    )
    assert "yaml" in json.loads(out_ns.read_text(encoding="utf-8"))["foreign"]
    (app / "src" / "yaml").rmdir()
    (app / "src" / "yaml.cpython-312-linux.so").write_bytes(b"")
    out_so = tmp_path / "res_so.json"
    subprocess.run(
        [sys.executable, "-I", str(RUN_TESTS_PY), "unittest", str(app), str(out_so), "toy_verify.test_demo"],
        env=env_base,
        check=True,
        capture_output=True,
        text=True,
    )
    assert "yaml" in json.loads(out_so.read_text(encoding="utf-8"))["foreign"]
    (app / "src" / "yaml.cpython-312-linux.so").unlink()


def test_v1_regression_legacy_template_hashes_and_cap_fix_median(tmp_path):
    """Legacy v1 verify.sh / run_tests.py hashes and v1 metrics.json remain valid; cap-fix-median stays untouched."""
    # 1. Legacy v1 SHA-256 parity hashes stay accepted by scan_generated_task
    assert "545c83b3397e8a72a0f94f972f17d2a2ec2786c2bb8f1e8ca91f7e356f2e8d9d" in benchmark_gen.LEGACY_TEMPLATE_PARITY_SHA256["tests/verify.sh"]
    assert "5b47bab74c42edf1d67f80bb3bf3c5e137fdb0627cf80d92cbf803f7e194822d" in benchmark_gen.LEGACY_TEMPLATE_PARITY_SHA256["tests/run_tests.py"]

    # 2. v1 metrics.json keeps exact v1 gating semantics (any failed expected test sets reward=0)
    expected = ["t.A.test_1", "t.A.test_2"]
    v1_doc = {"m1": {"description": "first", "tests": ["t.A.test_1"]}}
    assert benchmark_metrics.validate_metrics_doc(v1_doc, expected) == v1_doc
    rew_v1_fail, _ = _run_verify_scorer(
        tmp_path, outcomes={"t.A.test_1": "passed", "t.A.test_2": "failed"}, expected=expected, metrics_doc=v1_doc
    )
    assert rew_v1_fail == {"reward": 0, "integrity": 1, "metric.m1": 1.0}

    # 3. evaluate_three_point handles v2 collector metrics cleanly (raw range [0, 20])
    spec = importlib.util.spec_from_file_location("p3p_v2", FROM_SESSION_DIR / "tests" / "prove_three_point.py")
    assert spec and spec.loader
    p3p = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(p3p)
    v2_doc = _toy_structure_prediction_metrics()
    passed, errs = p3p.evaluate_three_point(
        good={"reward": 1, "integrity": 1, "metric.rmsd_angstrom": 1.5, "metric.tm_score": 0.9, "metric.valid_backbone": 1.0, "metric.style_notes": 1.0},
        nop={"reward": 0, "integrity": 1, "metric.rmsd_angstrom": 18.0, "metric.tm_score": 0.1, "metric.valid_backbone": 0.0, "metric.style_notes": 0.0},
        weak={"reward": 0, "integrity": 1, "metric.rmsd_angstrom": 12.0, "metric.tm_score": 0.3, "metric.valid_backbone": 0.0, "metric.style_notes": 1.0},
        require_weak=True,
        metrics=v2_doc,
    )
    assert passed and errs == [], errs

    # 16-char unit accepted; 17-char unit refused (pinned to gate.METRIC_UNIT_MAX_CHARS = 16)
    ok16 = benchmark_metrics.validate_requested_metrics([{"name": "latency", "description": "p95", "kind": "continuous", "source": "collector", "unit": "x" * 16}])
    assert ok16[0]["unit"] == "x" * 16
    with pytest.raises(ValueError, match="exceeds 16"):
        benchmark_metrics.validate_requested_metrics([{"name": "latency", "description": "p95", "kind": "continuous", "source": "collector", "unit": "x" * 17}])

    # 4. cap-fix-median remains intact
    fix_median = HARBOR_DIR / "tasks" / "cap-fix-median"
    assert (fix_median / "task.toml").is_file() and (fix_median / "tests" / "test.sh").is_file()


def test_single_validator_parity_with_gate(monkeypatch):
    """A1a + A3a single-validator contract: gate delegates to benchmark_metrics and pins constants identically."""
    import gate

    assert benchmark_metrics.MAX_UNIT_CHARS == gate.METRIC_UNIT_MAX_CHARS == 16
    assert frozenset(benchmark_metrics.VALID_METRIC_KINDS) == gate.METRIC_KINDS
    assert frozenset(benchmark_metrics.VALID_METRIC_DIRECTIONS) == gate.METRIC_DIRECTIONS

    # Verify gate.normalize_metric_declaration & gate.validate_metric_unit actually delegate to benchmark_metrics
    seen: list[str] = []
    real_norm = benchmark_metrics.normalize_metric_declaration
    real_unit = benchmark_metrics.validate_metric_unit

    def _spy_norm(raw):
        seen.append("norm")
        return real_norm(raw)

    def _spy_unit(u):
        seen.append("unit")
        return real_unit(u)

    monkeypatch.setattr(benchmark_metrics, "normalize_metric_declaration", _spy_norm)
    monkeypatch.setattr(benchmark_metrics, "validate_metric_unit", _spy_unit)

    norm = gate.normalize_metric_declaration({"kind": "continuous", "direction": "lower_is_better", "range": [0, 20], "unit": "A"})
    assert norm == {"kind": "continuous", "direction": "lower_is_better", "range_min": 0.0, "range_max": 20.0, "unit": "A"}
    assert gate.validate_metric_unit("ms") == "ms"
    # normalize_metric_declaration internally delegates unit validation to validate_metric_unit as well.
    assert seen == ["norm", "unit", "unit"]

    # Fail-soft per-task catch in gate._parse_metrics_json_doc still records _error without crashing
    parsed = gate._parse_metrics_json_doc(
        {"schema_version": 2, "metrics": {"bad_unit": {"kind": "continuous", "unit": "x" * 17}}},
        task_name="toy/bad",
    )
    assert "_error" in parsed["bad_unit"]
    assert "exceeds 16" in parsed["bad_unit"]["_error"]


def test_prove_three_point_directional_metric_check():
    """A1a directional check: catches inverted directions and flat continuous collectors on good vs weak/nop."""
    spec = importlib.util.spec_from_file_location("p3p_dir", FROM_SESSION_DIR / "tests" / "prove_three_point.py")
    assert spec and spec.loader
    p3p = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(p3p)

    v2_doc = _toy_structure_prediction_metrics()
    good = {"reward": 1, "integrity": 1, "metric.rmsd_angstrom": 1.5, "metric.tm_score": 0.9, "metric.valid_backbone": 1.0, "metric.style_notes": 1.0}
    nop = {"reward": 0, "integrity": 1, "metric.rmsd_angstrom": 18.0, "metric.tm_score": 0.1, "metric.valid_backbone": 0.0, "metric.style_notes": 0.0}
    weak = {"reward": 0, "integrity": 1, "metric.rmsd_angstrom": 12.0, "metric.tm_score": 0.3, "metric.valid_backbone": 1.0, "metric.style_notes": 1.0}

    # 1. Valid: continuous metrics strictly improve in their declared directions; weak may legitimately tie a gating/side metric.
    ok, errs = p3p.evaluate_three_point(good, nop, weak, require_weak=True, metrics=v2_doc)
    assert ok and errs == [], errs

    # 2. Inverted lower_is_better declared wrongly as higher_is_better -> FAILS specifically on weak:!
    # Keep nop=0.0 so good (1.5) > nop (0.0) is NOT inverted on nop; only weak: catches good (1.5) < weak (12.0).
    inverted_doc = json.loads(json.dumps(v2_doc))
    inverted_doc["metrics"]["rmsd_angstrom"]["direction"] = "higher_is_better"
    nop_non_inv = dict(nop)
    nop_non_inv["metric.rmsd_angstrom"] = 0.0
    ok_inv, errs_inv = p3p.evaluate_three_point(good, nop_non_inv, weak, require_weak=True, metrics=inverted_doc)
    assert not ok_inv
    assert any(e.startswith("weak:") and "metric.rmsd_angstrom" in e and "inverted" in e for e in errs_inv), errs_inv

    # 3. Inverted higher_is_better declared wrongly as lower_is_better -> FAILS specifically on weak:!
    inverted_tm = json.loads(json.dumps(v2_doc))
    inverted_tm["metrics"]["tm_score"]["direction"] = "lower_is_better"
    nop_tm_non_inv = dict(nop)
    nop_tm_non_inv["metric.tm_score"] = 1.0
    ok_tm, errs_tm = p3p.evaluate_three_point(good, nop_tm_non_inv, weak, require_weak=True, metrics=inverted_tm)
    assert not ok_tm
    assert any(e.startswith("weak:") and "metric.tm_score" in e and "inverted" in e for e in errs_tm), errs_tm

    # 4. Flat continuous collector (good == weak) -> FAILS!
    weak_flat = dict(weak)
    weak_flat["metric.rmsd_angstrom"] = 1.5
    ok_flat, errs_flat = p3p.evaluate_three_point(good, nop, weak_flat, require_weak=True, metrics=v2_doc)
    assert not ok_flat
    assert any("metric.rmsd_angstrom" in e and "did not separate" in e for e in errs_flat), errs_flat

    # 5. Flat continuous collector vs nop in 2-point proof (weak=None) -> FAILS!
    nop_flat = dict(nop)
    nop_flat["metric.tm_score"] = 0.9
    ok_nop, errs_nop = p3p.evaluate_three_point(good, nop_flat, None, require_weak=False, metrics=v2_doc)
    assert not ok_nop
    assert any("metric.tm_score" in e and "did not separate" in e for e in errs_nop), errs_nop

    # 6. All declared non-side metrics tied between good and weak -> FAILS!
    v1_doc = {"m1": {"description": "first", "tests": ["t.A.test_1"]}}
    ok_tie, errs_tie = p3p.evaluate_three_point(
        {"reward": 1, "integrity": 1, "metric.m1": 1.0},
        {"reward": 0, "integrity": 1, "metric.m1": 0.0},
        {"reward": 0, "integrity": 1, "metric.m1": 1.0},
        require_weak=True,
        metrics=v1_doc,
    )
    assert not ok_tie
    assert any("no declared non-side metric separated" in e for e in errs_tie), errs_tie
