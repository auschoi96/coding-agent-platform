"""Tests for named benchmark metrics (Option c'): validator, verifier, 3-point proof, generator, adopter, and gate isolation."""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import HARBOR_DIR, REPO

if str(HARBOR_DIR) not in sys.path:
    sys.path.insert(0, str(HARBOR_DIR))

from cap_harbor import adopt_benchmark, benchmark_gen, benchmark_metrics  # noqa: E402
import gate  # noqa: E402

FROM_SESSION_DIR = HARBOR_DIR / "task-template" / "from-session"
VERIFY_SH = FROM_SESSION_DIR / "tests" / "verify.sh"


def _load_prove_three_point():
    import importlib.util

    script = FROM_SESSION_DIR / "tests" / "prove_three_point.py"
    spec = importlib.util.spec_from_file_location("cap_prove_three_point_test", script)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _extract_verify_python() -> str:
    text = VERIFY_SH.read_text(encoding="utf-8")
    m = re.search(r"python3 -I - \"\$results\" \"\$expected\" \"\$logs/reward\.json\" \"\$metrics\" <<'PY'\n(.*?)\nPY", text, re.DOTALL)
    assert m, "could not locate inline python block in verify.sh"
    return m.group(1)


def _run_verify_python(tmp_path: Path, *, outcomes: dict[str, str], foreign: list[str], expected: list[str], metrics_doc: object = None, write_metrics: bool = False) -> tuple[dict, str]:
    results_p = tmp_path / "test-results.json"
    expected_p = tmp_path / "expected_tests.json"
    reward_p = tmp_path / "reward.json"
    metrics_p = tmp_path / "metrics.json"
    results_p.write_text(json.dumps({"outcomes": outcomes, "foreign": foreign}), encoding="utf-8")
    expected_p.write_text(json.dumps({"tests": expected}), encoding="utf-8")
    if write_metrics:
        if isinstance(metrics_doc, str):
            metrics_p.write_text(metrics_doc, encoding="utf-8")
        else:
            metrics_p.write_text(json.dumps(metrics_doc), encoding="utf-8")
    code = _extract_verify_python()
    proc = subprocess.run(
        [sys.executable, "-I", "-c", code, str(results_p), str(expected_p), str(reward_p), str(metrics_p)],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(reward_p.read_text(encoding="utf-8")), proc.stdout + proc.stderr


def test_validate_requested_metrics_rules():
    assert benchmark_metrics.validate_requested_metrics(None) == []
    assert benchmark_metrics.validate_requested_metrics("") == []
    assert benchmark_metrics.validate_requested_metrics("   ") == []
    assert benchmark_metrics.validate_requested_metrics([]) == []

    valid = [{"name": "schema_accuracy", "description": "  Checks UC view schema  "}]
    assert benchmark_metrics.validate_requested_metrics(json.dumps(valid)) == [
        {"name": "schema_accuracy", "description": "Checks UC view schema"}
    ]

    # Reject > 5 metrics
    six = [{"name": f"m_{i}", "description": f"desc {i}"} for i in range(6)]
    with pytest.raises(ValueError, match="at most 5"):
        benchmark_metrics.validate_requested_metrics(six)

    # Reject > 4096 bytes
    with pytest.raises(ValueError, match="4096"):
        benchmark_metrics.validate_requested_metrics("[" + " " * 4100 + "]")

    # Reject bad names, duplicate names, extra keys, control/invisible chars, overlong descriptions
    for bad in (
        [{"name": "BadName", "description": "ok"}],
        [{"name": "bad-name", "description": "ok"}],
        [{"name": "_lead", "description": "ok"}],
        [{"name": "m1", "description": "ok"}, {"name": "m1", "description": "ok2"}],
        [{"name": "m1", "description": "ok", "extra": 1}],
        [{"name": "m1", "description": "bad\u200bchar"}],
        [{"name": "m1", "description": "bad\x00char"}],
        [{"name": "m1", "description": "   "}],
        [{"name": "m1", "description": "x" * 201}],
    ):
        with pytest.raises(ValueError):
            benchmark_metrics.validate_requested_metrics(bad)


def test_validate_metrics_doc_fail_closed(tmp_path):
    expected = ["tests.test_a.T.test_1", "tests.test_a.T.test_2"]
    good_doc = {
        "accuracy": {"description": "Checks accuracy", "tests": ["tests.test_a.T.test_1"]},
        "safety": {"description": "Checks safety", "tests": ["tests.test_a.T.test_1", "tests.test_a.T.test_2"]},
    }
    assert benchmark_metrics.validate_metrics_doc(good_doc, expected) == good_doc

    # Empty {} refused
    with pytest.raises(ValueError, match="at least 1 metric"):
        benchmark_metrics.validate_metrics_doc({}, expected)

    # > 10 metrics refused
    eleven = {f"m_{i}": {"description": "d", "tests": ["tests.test_a.T.test_1"]} for i in range(11)}
    with pytest.raises(ValueError, match="10"):
        benchmark_metrics.validate_metrics_doc(eleven, expected)

    # 0 tests refused
    with pytest.raises(ValueError, match="non-empty 'tests' list"):
        benchmark_metrics.validate_metrics_doc({"m1": {"description": "d", "tests": []}}, expected)

    # Unknown test ID refused
    with pytest.raises(ValueError, match="unknown test ID"):
        benchmark_metrics.validate_metrics_doc({"m1": {"description": "d", "tests": ["tests.test_a.T.unknown"]}}, expected)

    # Missing required metric refused
    with pytest.raises(ValueError, match="missing requested"):
        benchmark_metrics.validate_metrics_doc(
            {"accuracy": {"description": "Checks accuracy", "tests": ["tests.test_a.T.test_1"]}},
            expected,
            required_names=["accuracy", "safety"],
        )

    # Extra unrequested metric refused
    with pytest.raises(ValueError, match="unrequested"):
        benchmark_metrics.validate_metrics_doc(
            good_doc,
            expected,
            required_names=["accuracy"],
        )

    # Duplicate test ID refused
    with pytest.raises(ValueError, match="duplicate test ID"):
        benchmark_metrics.validate_metrics_doc(
            {"m1": {"description": "d", "tests": ["tests.test_a.T.test_1", "tests.test_a.T.test_1"]}},
            expected,
        )

    # Extra key refused
    with pytest.raises(ValueError, match="exact keys"):
        benchmark_metrics.validate_metrics_doc(
            {"m1": {"description": "d", "tests": ["tests.test_a.T.test_1"], "weight": 1}},
            expected,
        )

    # Symlink metrics.json refused
    real_f = tmp_path / "real.json"
    real_f.write_text(json.dumps(good_doc), encoding="utf-8")
    link_f = tmp_path / "metrics.json"
    link_f.symlink_to(real_f)
    with pytest.raises(ValueError, match="symlink"):
        benchmark_metrics.validate_metrics_file(link_f, expected)


def test_verify_sh_emits_metrics_and_fails_closed(tmp_path):
    expected = ["t1", "t2", "t3"]
    metrics_doc = {
        "core": {"description": "Core behavior", "tests": ["t1", "t2"]},
        "edge": {"description": "Edge case", "tests": ["t3"]},
    }

    # 1. Existing task without metrics.json -> exact {"reward": ..., "integrity": ...}
    d_no_m = tmp_path / "no_metrics"
    d_no_m.mkdir()
    r_no_m, _ = _run_verify_python(d_no_m, outcomes={"t1": "passed", "t2": "passed", "t3": "passed"}, foreign=[], expected=expected)
    assert r_no_m == {"reward": 1, "integrity": 1}

    # 2. Good / weak / nop metric pass shares
    for name, outcomes, exp_reward in (
        ("good", {"t1": "passed", "t2": "passed", "t3": "passed"}, {"reward": 1, "integrity": 1, "metric.core": 1.0, "metric.edge": 1.0}),
        ("weak", {"t1": "passed", "t2": "failed", "t3": "failed"}, {"reward": 0, "integrity": 1, "metric.core": 0.5, "metric.edge": 0.0}),
        ("nop", {"t1": "failed", "t2": "failed", "t3": "failed"}, {"reward": 0, "integrity": 1, "metric.core": 0.0, "metric.edge": 0.0}),
    ):
        d = tmp_path / name
        d.mkdir()
        got, _ = _run_verify_python(d, outcomes=outcomes, foreign=[], expected=expected, metrics_doc=metrics_doc, write_metrics=True)
        assert got == exp_reward

    # 3. Integrity == 0 (foreign module) -> NO metric.* keys
    d_for = tmp_path / "foreign"
    d_for.mkdir()
    r_for, _ = _run_verify_python(
        d_for, outcomes={"t1": "passed", "t2": "passed", "t3": "passed"}, foreign=["pytest"], expected=expected, metrics_doc=metrics_doc, write_metrics=True
    )
    assert r_for == {"reward": 0, "integrity": 0}

    # 4. Invalid metrics.json (0 tests, unknown test id, duplicate test id, bad name, malformed JSON) -> reward 0, NO metric.* keys
    for idx, bad_doc in enumerate([
        {"core": {"description": "d", "tests": []}},
        {"core": {"description": "d", "tests": ["unknown_t"]}},
        {"core": {"description": "d", "tests": ["t1", "t1"]}},
        {"BadName": {"description": "d", "tests": ["t1"]}},
        "{not-json",
    ]):
        d_bad = tmp_path / f"bad_{idx}"
        d_bad.mkdir()
        r_bad, out_bad = _run_verify_python(
            d_bad, outcomes={"t1": "passed", "t2": "passed", "t3": "passed"}, foreign=[], expected=expected, metrics_doc=bad_doc, write_metrics=True
        )
        assert r_bad == {"reward": 0, "integrity": 1}
        assert "invalid metrics.json" in out_bad

    # 5. Symlinked metrics.json -> reward 0, NO metric.* keys
    d_sym = tmp_path / "sym"
    d_sym.mkdir()
    real_m = tmp_path / "real_metrics.json"
    real_m.write_text(json.dumps(metrics_doc), encoding="utf-8")
    (d_sym / "metrics.json").symlink_to(real_m)
    (d_sym / "test-results.json").write_text(
        json.dumps({"outcomes": {"t1": "passed", "t2": "passed", "t3": "passed"}, "foreign": []}), encoding="utf-8"
    )
    (d_sym / "expected_tests.json").write_text(json.dumps({"tests": expected}), encoding="utf-8")
    proc_sym = subprocess.run(
        [sys.executable, "-I", "-c", _extract_verify_python(), str(d_sym / "test-results.json"), str(d_sym / "expected_tests.json"), str(d_sym / "reward.json"), str(d_sym / "metrics.json")],
        capture_output=True,
        text=True,
        check=True,
    )
    assert json.loads((d_sym / "reward.json").read_text(encoding="utf-8")) == {"reward": 0, "integrity": 1}
    assert "invalid metrics.json" in proc_sym.stdout + proc_sym.stderr

    # 6. Missing outcome for a metric test ID must NOT count as passed
    d_miss = tmp_path / "missing_outcome"
    d_miss.mkdir()
    r_miss, _ = _run_verify_python(
        d_miss, outcomes={"t1": "passed"}, foreign=[], expected=["t1", "t2"], metrics_doc={"core": {"description": "Core", "tests": ["t1", "t2"]}}, write_metrics=True
    )
    assert r_miss == {"reward": 0, "integrity": 1, "metric.core": 0.5}


def test_prove_three_point_evaluates_metrics():
    ptp = _load_prove_three_point()
    metrics = {"core": {"description": "Core", "tests": ["t1"]}, "edge": {"description": "Edge", "tests": ["t2"]}}
    ok, errs = ptp.evaluate_three_point(
        {"reward": 1, "integrity": 1, "metric.core": 1.0, "metric.edge": 1.0},
        {"reward": 0, "integrity": 1, "metric.core": 0.0, "metric.edge": 0.0},
        {"reward": 0, "integrity": 1, "metric.core": 1.0, "metric.edge": 0.0},
        require_weak=True,
        metrics=metrics,
    )
    assert ok and errs == []

    # Fails if good is missing metric.* or metric.* != 1.0
    ok_bad, errs_bad = ptp.evaluate_three_point(
        {"reward": 1, "integrity": 1, "metric.core": 1.0, "metric.edge": 0.5},
        {"reward": 0, "integrity": 1, "metric.core": 0.0, "metric.edge": 0.0},
        metrics=metrics,
    )
    assert not ok_bad
    assert any("metric.edge" in e for e in errs_bad)


def test_benchmark_gen_and_adopt_enforce_metrics(tmp_path):
    # Stage generation task with metrics_json
    vol = tmp_path / "vol"
    ex_dir = vol / "ex_1"
    ex_dir.mkdir(parents=True)
    (ex_dir / "trajectory.json").write_text('{"steps": []}', encoding="utf-8")
    (ex_dir / "metadata.json").write_text('{"example_id": "ex_1", "label": "good"}', encoding="utf-8")

    staged = benchmark_gen.stage_generation_task(
        tmp_path / "stage",
        vol,
        HARBOR_DIR,
        primary_example_id="ex_1",
        example_ids=["ex_1"],
        task_slug="fix-schema",
        metrics_json=json.dumps([{"name": "schema_ok", "description": "Checks schema"}]),
    )
    req = json.loads((staged / "environment" / "base" / "request.json").read_text(encoding="utf-8"))
    assert req["metrics"] == [{"name": "schema_ok", "description": "Checks schema"}]

    # Build a minimal valid generated task dir and check scan_generated_task with metrics.json
    task_dir = tmp_path / "gen-task"
    (task_dir / "environment").mkdir(parents=True)
    (task_dir / "tests").mkdir()
    (task_dir / "solution").mkdir()
    (task_dir / "task.toml").write_text(
        'schema_version = "1.0"\nartifacts = ["/app"]\n\n[task]\nname = "custom/fix-schema"\n\n[verifier]\nenvironment_mode = "separate"\n',
        encoding="utf-8",
    )
    (task_dir / "instruction.md").write_text("Fix the schema. The workspace is in /app.\n", encoding="utf-8")
    (task_dir / "environment" / "Dockerfile").write_text(
        "FROM ubuntu:24.04\nRUN cp -a /app /opt/cap-base && : > /opt/cap-base.sha256\n", encoding="utf-8"
    )
    (task_dir / "tests" / "test.sh").write_text('#!/bin/bash\nexec bash "$(dirname "$0")/verify.sh"\n', encoding="utf-8")
    (task_dir / "tests" / "verify.sh").write_bytes((FROM_SESSION_DIR / "tests" / "verify.sh").read_bytes())
    (task_dir / "tests" / "run_tests.py").write_bytes((FROM_SESSION_DIR / "tests" / "run_tests.py").read_bytes())
    (task_dir / "tests" / "expected_tests.json").write_text('{"tests": ["t1", "t2"]}\n', encoding="utf-8")
    (task_dir / "solution" / "solve.sh").write_text('#!/bin/bash\ncd "${CAP_APP:-/app}"\n', encoding="utf-8")

    # Missing tests/metrics.json when requested_metrics provided -> refused
    issues_missing = benchmark_gen.scan_generated_task(
        task_dir, FROM_SESSION_DIR, code_dir=HARBOR_DIR, requested_metrics=[{"name": "schema_ok", "description": "Checks schema"}]
    )
    assert any("tests/metrics.json" in i for i in issues_missing)

    # Unknown test ID -> refused
    (task_dir / "tests" / "metrics.json").write_text(
        json.dumps({"schema_ok": {"description": "Checks schema", "tests": ["unknown_id"]}}), encoding="utf-8"
    )
    issues_unknown = benchmark_gen.scan_generated_task(
        task_dir, FROM_SESSION_DIR, code_dir=HARBOR_DIR, requested_metrics=[{"name": "schema_ok", "description": "Checks schema"}]
    )
    assert any("unknown test ID" in i for i in issues_unknown)

    # Valid metrics.json -> clean
    (task_dir / "tests" / "metrics.json").write_text(
        json.dumps({"schema_ok": {"description": "Checks schema", "tests": ["t1"]}}), encoding="utf-8"
    )
    assert benchmark_gen.scan_generated_task(
        task_dir, FROM_SESSION_DIR, code_dir=HARBOR_DIR, requested_metrics=[{"name": "schema_ok", "description": "Checks schema"}]
    ) == []

    # Extra unrequested metric when metrics were requested -> refused
    (task_dir / "tests" / "metrics.json").write_text(
        json.dumps({
            "schema_ok": {"description": "Checks schema", "tests": ["t1"]},
            "bonus_metric": {"description": "Unrequested", "tests": ["t2"]},
        }),
        encoding="utf-8",
    )
    issues_extra = benchmark_gen.scan_generated_task(
        task_dir, FROM_SESSION_DIR, code_dir=HARBOR_DIR, requested_metrics=[{"name": "schema_ok", "description": "Checks schema"}]
    )
    assert any("unrequested" in i for i in issues_extra)

    # Unexpected tests/metrics.json when NO metrics were requested -> refused
    issues_unrequested_file = benchmark_gen.scan_generated_task(
        task_dir, FROM_SESSION_DIR, code_dir=HARBOR_DIR, requested_metrics=[]
    )
    assert any("unexpected tests/metrics.json" in i for i in issues_unrequested_file)

    # adopt_benchmark fails closed on invalid tests/metrics.json
    gen_dir = tmp_path / "gen_dir"
    (gen_dir / "task" / "tests").mkdir(parents=True)
    (gen_dir / "task" / "solution").mkdir(parents=True)
    (gen_dir / "task" / "task.toml").write_text('[task]\nname = "custom/fix-schema"\n', encoding="utf-8")
    (gen_dir / "task" / "tests" / "expected_tests.json").write_text('{"tests": ["t1"]}\n', encoding="utf-8")
    (gen_dir / "task" / "tests" / "metrics.json").write_text(
        json.dumps({"schema_ok": {"description": "Checks schema", "tests": ["nonexistent"]}}), encoding="utf-8"
    )
    (gen_dir / "report.json").write_text(
        json.dumps({
            "status": "passed",
            "gen_integrity": {"verdict": "clean"},
            "static_issues": [],
            "lint_errors": [],
            "proof": {
                "passed": True,
                "errors": [],
                "good": {"reward": 1, "integrity": 1},
                "nop": {"reward": 0, "integrity": 1},
                "weak": None,
            },
        }),
        encoding="utf-8",
    )
    rel_dir = tmp_path / "release"
    (rel_dir / "ops" / "cap_kit_ops").mkdir(parents=True)
    (rel_dir / "ops" / "cap_kit_ops" / "changes.py").write_text("# stub\n", encoding="utf-8")
    inst_dir = tmp_path / "installed"
    inst_dir.mkdir()
    with pytest.raises(ValueError, match="unknown test ID"):
        adopt_benchmark.adopt_benchmark(
            gen_dir=gen_dir,
            installed=inst_dir,
            release=rel_dir,
            out=tmp_path / "out",
            env="dev",
            change_id="chg-1",
            base_release="a" * 64,
            task_repo="custom",
            task_slug="fix-schema",
            suite_name="own-work",
            work_type="coding",
        )


def test_gate_ignores_metric_keys_in_rewards():
    from types import SimpleNamespace

    # Extra metric.* keys must not affect per_task, canary_passes, or verdict.
    rows_plain = [
        SimpleNamespace(trial_id="t1", task_name="task_a", suite="s.yaml", reward=1.0, rewards={"reward": 1.0, "integrity": 1.0}, reward_valid=True, failure_cause=None),
        SimpleNamespace(trial_id="t2", task_name="task_b", suite="s.yaml", reward=0.0, rewards={"reward": 0.0, "integrity": 1.0}, reward_valid=True, failure_cause=None),
    ]
    rows_with_metrics = [
        SimpleNamespace(trial_id="t1", task_name="task_a", suite="s.yaml", reward=1.0, rewards={"reward": 1.0, "integrity": 1.0, "metric.m1": 0.0}, reward_valid=True, failure_cause=None),
        SimpleNamespace(trial_id="t2", task_name="task_b", suite="s.yaml", reward=0.0, rewards={"reward": 0.0, "integrity": 1.0, "metric.m1": 1.0}, reward_valid=True, failure_cause=None),
    ]
    assert gate.per_task(rows_plain, set()) == gate.per_task(rows_with_metrics, set())
    assert gate.canary_passes([{"run_id": "r1", "task_name": "task_b", "suite": "s.yaml", "reward": 0.0, "rewards": {"metric.m1": 1.0}}], None) == {}


def _extract_inline_py(verify_sh: Path) -> str:
    text = verify_sh.read_text(encoding="utf-8")
    m = re.search(r"python3 -I - [^\n]*<<'PY'\n(.*?)\nPY", text, re.DOTALL)
    assert m, f"could not locate inline python block in {verify_sh}"
    return m.group(1)


@pytest.mark.parametrize("template_name", ["from-pr", "from-session"])
def test_verify_pass_rule_three_arg_contract_on_from_pr_and_from_session(tmp_path, template_name):
    """Both from-pr and from-session inline Python verifiers accept the 3-arg contract used by test_from_pr_verifier."""
    code = _extract_inline_py(HARBOR_DIR / "task-template" / template_name / "tests" / "verify.sh")
    expected_p = tmp_path / f"{template_name}-expected.json"
    expected_p.write_text('{"tests": ["t1"]}', encoding="utf-8")

    # Malformed results -> reward=0, integrity=1 (matches test_from_pr_verifier.py:250-256)
    bad_results_p = tmp_path / f"{template_name}-bad-results.json"
    bad_reward_p = tmp_path / f"{template_name}-bad-reward.json"
    bad_results_p.write_text("not json", encoding="utf-8")
    subprocess.run(
        [sys.executable, "-I", "-c", code, str(bad_results_p), str(expected_p), str(bad_reward_p)],
        capture_output=True,
        text=True,
        check=True,
    )
    assert json.loads(bad_reward_p.read_text(encoding="utf-8")) == {"reward": 0, "integrity": 1}

    # Passing results -> reward=1, integrity=1
    ok_results_p = tmp_path / f"{template_name}-ok-results.json"
    ok_reward_p = tmp_path / f"{template_name}-ok-reward.json"
    ok_results_p.write_text('{"outcomes": {"t1": "passed"}, "foreign": []}', encoding="utf-8")
    subprocess.run(
        [sys.executable, "-I", "-c", code, str(ok_results_p), str(expected_p), str(ok_reward_p)],
        capture_output=True,
        text=True,
        check=True,
    )
    assert json.loads(ok_reward_p.read_text(encoding="utf-8")) == {"reward": 1, "integrity": 1}


FROM_PR_VERIFY_SHA256 = "bd0457417c7c57f14cc893445af49b711901cbe6961ed1f4b53aa80ff0ca0952"


def test_shipped_task_verify_sh_checksum_guard():
    """from-pr/tests/verify.sh and every shipped evals/kit-tests/tasks/*/*/tests/verify.sh stay byte-identical to 11f47465."""
    from_pr_verify = HARBOR_DIR / "task-template" / "from-pr" / "tests" / "verify.sh"
    assert hashlib.sha256(from_pr_verify.read_bytes()).hexdigest() == FROM_PR_VERIFY_SHA256
    shipped = sorted((REPO / "evals" / "kit-tests" / "tasks").glob("*/*/tests/verify.sh"))
    assert len(shipped) >= 49, f"expected >= 49 shipped verify.sh files, found {len(shipped)}"
    for path in shipped:
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        assert digest == FROM_PR_VERIFY_SHA256, f"{path} checksum {digest} != {FROM_PR_VERIFY_SHA256}"


@pytest.mark.parametrize("template_name", ["from-pr", "from-session"])
@pytest.mark.parametrize(
    "outcomes, expected_ids, expected_reward",
    [
        ({"t1": "passed"}, ["t1"], {"reward": 1, "integrity": 1}),
        ({"t1": "failed"}, ["t1"], {"reward": 0, "integrity": 1}),
        ({"t1": "error"}, ["t1"], {"reward": 0, "integrity": 1}),
        ({"t1": "passed", "t_extra": "failed"}, ["t1"], {"reward": 0, "integrity": 1}),
        ({"t1": "passed", "t_extra": "error"}, ["t1"], {"reward": 0, "integrity": 1}),
        ({"t1": "passed", "t_skip": "skipped"}, ["t1"], {"reward": 1, "integrity": 1}),
        ({"t1": "passed", "t_xpass": "xpassed"}, ["t1"], {"reward": 1, "integrity": 1}),
        ({"t1": "skipped"}, ["t1"], {"reward": 0, "integrity": 1}),
    ],
)
def test_verify_pass_rule_outcomes_on_both_templates(tmp_path, template_name, outcomes, expected_ids, expected_reward):
    """Both from-pr and from-session pass rules enforce all expected passed AND no test failed/errored."""
    code = _extract_inline_py(HARBOR_DIR / "task-template" / template_name / "tests" / "verify.sh")
    res_p = tmp_path / "test-results.json"
    exp_p = tmp_path / "expected_tests.json"
    rew_p = tmp_path / "reward.json"
    res_p.write_text(json.dumps({"outcomes": outcomes, "foreign": []}), encoding="utf-8")
    exp_p.write_text(json.dumps({"tests": expected_ids}), encoding="utf-8")
    subprocess.run([sys.executable, "-I", "-c", code, str(res_p), str(exp_p), str(rew_p)], capture_output=True, text=True, check=True)
    assert json.loads(rew_p.read_text(encoding="utf-8")) == expected_reward


@pytest.mark.parametrize("template_name", ["from-pr", "from-session"])
@pytest.mark.parametrize("content", ["[]", '{"outcomes": [], "foreign": []}', '{"outcomes": {}, "foreign": "x"}', "not json"])
def test_verify_pass_rule_malformed_results_on_both_templates(tmp_path, template_name, content):
    """Both from-pr and from-session pass rules score 0 on malformed test-results.json."""
    code = _extract_inline_py(HARBOR_DIR / "task-template" / template_name / "tests" / "verify.sh")
    res_p = tmp_path / "test-results.json"
    exp_p = tmp_path / "expected_tests.json"
    rew_p = tmp_path / "reward.json"
    res_p.write_text(content, encoding="utf-8")
    exp_p.write_text('{"tests": ["t1"]}', encoding="utf-8")
    subprocess.run([sys.executable, "-I", "-c", code, str(res_p), str(exp_p), str(rew_p)], capture_output=True, text=True, check=True)
    assert json.loads(rew_p.read_text(encoding="utf-8")) == {"reward": 0, "integrity": 1}


def test_jobs_yml_cap_benchmark_generate_forwards_all_declared_parameters():
    """Every parameter declared on cap-benchmark-generate in bundles/evals/resources/jobs.yml reaches its CLI flag."""
    import yaml

    jobs_cfg = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    job = jobs_cfg["resources"]["jobs"]["cap_benchmark_generate"]
    declared = [p["name"] for p in job["parameters"]]
    cli_params = job["tasks"][0]["python_wheel_task"]["parameters"]
    for name in declared:
        flag = f"--{name.replace('_', '-')}" + "={{job.parameters." + name + "}}"
        assert flag in cli_params, f"cap_benchmark_generate parameter {name!r} missing CLI flag {flag!r}"


def test_prove_three_point_fallback_validator_rejects_forbidden_unicode(tmp_path):
    """Standalone fallback in prove_three_point._load_task_metrics rejects control/invisible Unicode chars."""
    import importlib.util

    isolated_tests = tmp_path / "task" / "tests"
    isolated_tests.mkdir(parents=True)
    isolated_script = isolated_tests / "prove_three_point.py"
    isolated_script.write_bytes((FROM_SESSION_DIR / "tests" / "prove_three_point.py").read_bytes())
    spec = importlib.util.spec_from_file_location("cap_prove_three_point_isolated", isolated_script)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    (isolated_tests / "expected_tests.json").write_text('{"tests": ["t1"]}', encoding="utf-8")
    (isolated_tests / "metrics.json").write_text(
        json.dumps({"m1": {"description": "bad\u200bchar", "tests": ["t1"]}}), encoding="utf-8"
    )
    doc, err = mod._load_task_metrics(tmp_path / "task")
    assert doc is None and err is not None and "invalid description" in err

    (isolated_tests / "metrics.json").write_text(
        json.dumps({"m1": {"description": "ok", "tests": ["t1\x00"]}}), encoding="utf-8"
    )
    doc2, err2 = mod._load_task_metrics(tmp_path / "task")
    assert doc2 is None and err2 is not None and "invalid or unknown tests" in err2
