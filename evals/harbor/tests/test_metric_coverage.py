"""Coverage includes only the declared scope of counted attempts."""

import json
from datetime import datetime, timezone

import gate


def row(task, score=None, checksum="abc"):
    return {"task_name": task, "task_checksum": checksum, "rewards": {"metric.valid": score}}


def compute(rows, declarations, **options):
    result = gate.compute_metric_ci_rows(
        run_id="run", gated_at=datetime(2026, 12, 14, tzinfo=timezone.utc), suite_digest="s", cand_rows=rows,
        base_rows=options.pop("base", []), declarations=declarations, **options,
    )
    return {r["metric_name"]: r for r in result}


def test_zero_is_observed_missing_and_null_are_not_and_unrelated_trials_do_not_count():
    trials = [row("a", x) for x in (1, 1, 0, None, None)] + [
        {"task_name": "a", "task_checksum": "abc", "rewards": {}} for _ in range(5)
    ]
    trials += [{"task_name": "other", "rewards": {"metric.speed": 1}}, row("canary", 1)]
    results = compute(trials, {"a": {"valid": {}, "absent": {}}, "other": {"speed": {}},
                               "canary": {"trap": {}}}, canaries={"canary"})
    assert set(results) == {"valid", "speed", "absent"}
    score = results["valid"]
    detail = json.loads(score["labels"]["coverage_v1"])
    assert score["cand_trials"] == 3 and detail["eligible"] == 10
    assert detail["mean"] == 2 / 3 and len(detail["task_ids"]) == 1
    missing = results["absent"]
    assert missing["cand_trials"] == 0 and missing["delta"] is None and missing["arm_mean"] is None
    assert json.loads(missing["labels"]["coverage_v1"]) == {"eligible": 10, "mean": None, "task_ids": []}


def test_undeclared_scope_unknown_suppression_and_task_identity():
    def info(rows, declarations):
        return json.loads(compute(rows, declarations)["valid"]["labels"]["coverage_v1"])

    specs = {"a": {"valid": {}}}
    assert info([row("a", 0)], {})["eligible"] is None
    assert info([row("a", 0), row("b")], specs)["eligible"] is None
    assert info([row("a", 0), row("b", 1)], {**specs, "b": {"other": {}}})["eligible"] is None
    assert info([row("a", 0)], specs)["task_ids"] != info([row("a", 0, "new")], specs)["task_ids"]
    assert info([row("a", 1), row("a", 0, "new")], specs)["task_ids"] is None
    assert "coverage_v1" not in compute([row("a", 0)], specs, suppressed_reason="incomplete")["valid"]["labels"]


def test_coverage_is_per_run_and_not_the_paired_or_pooled_baseline():
    specs = {t: {"valid": {}} for t in ("a", "b", "c")}
    score = compute([row("a", 0), row("b", 1), row("b")], specs, base=[row("a", 1), row("c", 1)])["valid"]
    assert score["n_tasks"] == 1 and score["arm_mean"] == 0
    coverage = json.loads(score["labels"]["coverage_v1"])
    assert coverage["eligible"] == 3 and coverage["mean"] == .5 and len(coverage["task_ids"]) == 2


def test_declared_upper_bounds_are_not_exceeded_by_rounding_each_trial():
    for count, bound in [(11, 100.0), (15, 1000.0), (11, 0.1)]:
        result = compute([row("a", bound)] * count, {"a": {"valid": {"kind": "continuous", "range": [0, bound]}}})
        coverage = json.loads(result["valid"]["labels"]["coverage_v1"])
        assert coverage["eligible"] == count
        assert coverage["mean"] == bound


def test_silent_declarations_can_block_coverage_but_never_change_observed_metric_inference():
    rows = [row("a", 1), {"task_name": "b", "task_checksum": "abc", "rewards": {}}, row("c", 0)]
    base = [row("a", 0), row("c", 1)]
    observed = {"a": {"valid": {}}, "c": {"valid": {}}}
    expected = compute(rows, observed, base=base)["valid"]
    assert expected["ci_status"] == "ok"
    for extra in ({"unit": "ms"}, {"_error": "invalid"}, {"direction": "bad"}):
        actual = compute(rows, {**observed, "b": {"valid": extra}}, base=base)["valid"]
        assert {k: v for k, v in actual.items() if k != "labels"} == {
            k: v for k, v in expected.items() if k != "labels"
        }
        assert json.loads(actual["labels"]["coverage_v1"]) == {
            "conflict": True, "mean": None, "eligible": None, "task_ids": None
        }
