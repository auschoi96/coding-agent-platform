"""gate.py's pure functions: pass^k, the paired bootstrap, the verdict, hacked trials, work types, anchors, token ratios, profiles."""

import random
from math import comb
from types import SimpleNamespace as Row

import gate
import pytest


def test_pass_hat_k_is_unbiased_per_task():
    assert gate.pass_hat_k({"a": (5, 5), "b": (0, 5)}, 3) == 0.5
    assert abs(gate.pass_hat_k({"a": (4, 5)}, 2) - comb(4, 2) / comb(5, 2)) < 1e-12
    assert gate.pass_hat_k({"a": (4, 5)}, 1) == 0.8


def test_paired_saturated_suite_has_zero_delta_and_a_positive_mde():
    s = gate.paired({t: (5, 5) for t in "abcd"}, {t: (15, 15) for t in "abcd"}, seed=1)
    assert s["delta"] == 0 and s["ci_low"] <= 0 <= s["ci_high"] and s["mde"] > 0


def test_paired_detects_a_broad_drop_but_not_one_failure_on_four_tasks():
    base40 = {f"t{i}": (15, 15) for i in range(40)}
    drop40 = {f"t{i}": (2, 5) if i < 20 else (5, 5) for i in range(40)}
    assert gate.paired(drop40, base40, seed=2)["ci_high"] < 0
    drop4 = {"a": (4, 5), "b": (5, 5), "c": (5, 5), "d": (5, 5)}
    assert gate.paired(drop4, {t: (15, 15) for t in "abcd"}, seed=3)["ci_high"] >= 0


def test_paired_is_deterministic_bounded_and_empty_without_common_tasks():
    drop4 = {"a": (4, 5), "b": (5, 5), "c": (5, 5), "d": (5, 5)}
    same = {t: (5, 5) for t in "abcd"}
    assert gate.paired(drop4, same, seed=7) == gate.paired(drop4, same, seed=7)
    assert gate.paired({"x": (1, 1)}, {"y": (1, 1)}, seed=0) == {}
    s = gate.paired({"a": (0, 1)}, {"a": (1, 1)}, seed=5)
    assert -1 <= s["ci_low"] <= s["ci_high"] <= 1


BASE15 = {t: (15, 15) for t in "abcd"}
DROP4 = {"a": (4, 5), "b": (5, 5), "c": (5, 5), "d": (5, 5)}


def verdict(cand, base, **kw):
    return gate.decide(cand, base, gate.paired(cand, base, seed=3) if base else {}, **kw)


def test_decide_without_baseline():
    assert gate.decide(DROP4, {}, {})[0] == "no_baseline"


def test_decide_stable_task_needs_two_failures_of_five():
    v, _, broken = verdict(DROP4, BASE15)
    assert v == "no_detectable_change" and broken == []
    v, _, broken = verdict({**DROP4, "a": (3, 5)}, BASE15)
    assert v == "regression" and broken == ["a"]


def test_decide_short_runs_fail_on_every_attempt_failing():
    one = {"a": (0, 1), "b": (1, 1), "c": (1, 1), "d": (1, 1)}
    v, _, broken = verdict(one, BASE15)
    assert v == "regression" and broken == ["a"]
    two = {"a": (1, 2), "b": (2, 2), "c": (2, 2), "d": (2, 2)}
    assert verdict(two, BASE15)[2] == []
    assert verdict({**two, "a": (0, 2)}, BASE15)[2] == ["a"]


def test_decide_unstable_or_thin_baselines_are_not_stable_breaks():
    v, _, broken = verdict(DROP4, {**BASE15, "a": (14, 15)})
    assert v == "no_detectable_change" and broken == []
    v, _, broken = verdict(DROP4, {t: (2, 2) for t in "abcd"})
    assert v == "no_detectable_change" and broken == []


def test_decide_statistical_regression_and_improvement():
    base40 = {f"t{i}": (15, 15) for i in range(40)}
    drop40 = {f"t{i}": (2, 5) if i < 20 else (5, 5) for i in range(40)}
    v, reasons, _ = gate.decide(drop40, base40, gate.paired(drop40, base40, seed=2))
    assert v == "regression" and reasons[0].startswith("pass@1 down")
    up = {f"t{i}": (5, 5) for i in range(40)}
    assert gate.decide(up, drop40, gate.paired(up, drop40, seed=4))[0] == "improvement"


def test_decide_anchors_two_bars():
    c, b = {"a": (3, 5), "b": (3, 5)}, {"a": (15, 15), "b": (15, 15)}
    st = gate.paired(c, b, seed=1)
    assert gate.decide(c, b, st)[2] == ["a", "b"]
    assert gate.decide(c, b, st, anchors={"a"})[2] == ["a"]
    c5 = {"a": (3, 5), "b": (0, 5)}
    assert gate.decide(c5, b, gate.paired(c5, b, seed=1), anchors={"a"})[2] == ["a", "b"]
    c4 = {"a": (5, 5), "b": (1, 5)}
    assert gate.decide(c4, b, gate.paired(c4, b, seed=1), anchors={"a"})[2] == []
    c1 = {"a": (5, 5), "b": (0, 1)}
    assert gate.decide(c1, b, gate.paired(c1, b, seed=1), anchors={"a"})[2] == []
    assert gate.decide(c5, b, gate.paired(c5, b, seed=1), anchors=set())[2] == ["b"]


def test_per_task_counts_hacked_trials_as_failed():
    rows = [Row(task_name="a", reward=1.0, trial_id="1"), Row(task_name="a", reward=1.0, trial_id="2"),
            Row(task_name="b", reward=0.0, trial_id="3")]
    assert gate.per_task(rows) == {"a": (2, 2), "b": (0, 1)}
    assert gate.per_task(rows, frozenset({"2"})) == {"a": (1, 2), "b": (0, 1)}
    assert gate.per_task(rows, frozenset({"3"})) == {"a": (2, 2), "b": (0, 1)}


def test_work_types_weighting():
    c2 = {"f1": (1, 5), "f2": (1, 5), "d1": (5, 5), "d2": (3, 5), "d3": (4, 5)}
    b2 = {"f1": (9, 15), "f2": (9, 15), "d1": (15, 15), "d2": (9, 15), "d3": (12, 15)}
    wt = {"feature": (3.0, ["f1", "f2"]), "debugging": (1.0, ["d1", "d2", "d3"])}
    assert abs(gate.paired(c2, b2, seed=5, work_types=wt)["delta"] - (-0.3)) < 1e-12
    assert abs(gate.paired(c2, b2, seed=5)["delta"] - (-0.16)) < 1e-12
    rng = random.Random(3)
    tasks = [f"t{i}" for i in range(8)]
    cand = {t: (rng.randint(0, 5), 5) for t in tasks}
    base = {t: (rng.randint(0, 15), 15) for t in tasks}
    assert gate.paired(cand, base, seed=11, work_types={"all": (1.0, tasks)}) == gate.paired(cand, base, seed=11)
    assert gate.strata(["f1", "d1"], wt) == [(3.0, ["f1"]), (1.0, ["d1"])]


def test_work_types_of_patterns_and_errors():
    prof = {"work_types": {"build": {"weight": 2, "tasks": ["compile-*", "polyglot-*"]}, "data": {"tasks": ["regex-log"]},
                           "empty": {"tasks": ["nope"]}}}
    w, un = gate.work_types_of(prof, ["compile-compcert", "polyglot-c-py", "regex-log", "dna-insert"])
    assert w == {"build": (2.0, ["compile-compcert", "polyglot-c-py"]), "data": (1.0, ["regex-log"])} and un == ["dna-insert"]
    assert gate.work_types_of({"work_types": {"a": {"tasks": ["*"]}, "b": {"tasks": ["x"]}}}, ["x", "y"])[0] == {"a": (1.0, ["x", "y"])}
    assert gate.work_types_of({}, ["x"]) == ({}, ["x"])
    w, un = gate.work_types_of({"work_types": {"p": {"tasks": "polyglot-*"}}}, ["polyglot-c-py", "extract-elf"])
    assert w == {"p": (1.0, ["polyglot-c-py"])} and un == ["extract-elf"]
    for bad in ({"work_types": {"a": {"weight": 0, "tasks": ["*"]}}}, {"work_types": {"unassigned": {"tasks": ["*"]}}},
                {"work_types": {"a": {"weight": float("inf"), "tasks": ["*"]}}}, {"work_types": {"a": None}},
                {"work_types": {"a": {"tasks": {"x": 1}}}}, {"work_types": ["a"]}):
        with pytest.raises(ValueError):
            gate.work_types_of(bad, ["x"])


def test_anchors_of():
    assert gate.anchors_of({}, ["a"]) is None
    assert gate.anchors_of({"anchors": ["re*", "prove-plus-comm"]}, ["regex-log", "prove-plus-comm", "x"]) == {"regex-log", "prove-plus-comm"}
    assert gate.anchors_of({"anchors": "regex-log"}, ["regex-log", "x"]) == {"regex-log"}


def noisy(rng, mean, n, cv=0.12):
    return [max(1.0, rng.gauss(mean, cv * mean)) for _ in range(n)]


def test_token_ratio_known_answers():
    rng = random.Random(1)
    tasks = {f"t{i}": 50_000 * (1 + i) for i in range(6)}
    base = {t: noisy(rng, m, 15) for t, m in tasks.items()}
    same = gate.token_ratio({t: noisy(rng, m, 5) for t, m in tasks.items()}, base, seed=7)
    assert same["ci_low"] < 1 < same["ci_high"]
    assert gate.token_ratio({t: noisy(rng, m * 1.3, 5) for t, m in tasks.items()}, base, seed=7)["ci_low"] > 1.10
    assert gate.token_ratio({t: noisy(rng, m * 1.05, 5) for t, m in tasks.items()}, base, seed=7)["ci_low"] <= 1.10
    assert gate.token_ratio({"a": [1.0]}, {"b": [1.0]}, seed=1) == {}
    assert gate.token_ratio({"a": [2.0], "b": [4.0]}, {"a": [1.0], "b": [2.0]}, seed=1)["ratio"] == 2.0


def test_median_ratio():
    assert gate.median_ratio({"a": [22318.0] * 5}, {"a": [22318.0] * 15}) == 1.0
    mr = gate.median_ratio({"a": [24000.0, 24000, 23990], "b": [15000.0]}, {"a": [22318.0], "b": [13945.0]})
    assert abs(mr - ((24000 / 22318) * (15000 / 13945)) ** 0.5) < 1e-9
    assert gate.median_ratio({"a": [1.0]}, {"b": [1.0]}) is None
    wt = {"feature": (1.0, ["f1"]), "debugging": (1.0, ["d1", "d2"])}
    num, den = {"f1": [200.0], "d1": [100.0], "d2": [100.0]}, {"f1": [100.0], "d1": [100.0], "d2": [100.0]}
    assert abs(gate.token_ratio(num, den, seed=1, work_types=wt)["ratio"] - 2 ** 0.5) < 1e-12
    assert abs(gate.median_ratio(num, den, wt) - 2 ** 0.5) < 1e-12


def test_decide_tokens():
    up30 = {"ratio": 1.3, "ci_low": 1.2, "ci_high": 1.4}
    flat = {"ci_low": -0.1, "ci_high": 0.1, "delta": 0.0}
    better = {"ci_low": 0.05, "ci_high": 0.3, "delta": 0.15}
    reg, notes = gate.decide_tokens(up30, None, flat, 0.10, 0.02)
    assert len(reg) == 1 and not notes
    reg, notes = gate.decide_tokens(up30, 1.08, better, 0.10, 0.02)
    assert not reg and len(notes) == 2 and all(n.endswith("with pass@1 up") for n in notes)
    assert gate.decide_tokens({}, 1.015, flat, 0.10, 0.02) == ([], [])
    reg, notes = gate.decide_tokens({}, 1.096, flat, 0.10, 0.02)
    assert len(reg) == 1 and "initial context up 9.6%" in reg[0]
    assert gate.decide_tokens({}, None, {}, 0.10, 0.02) == ([], [])


def test_incomplete():
    tasks = {f"t{i}" for i in range(10)}
    full = {t: (5, 5) for t in tasks}
    assert gate.incomplete(full, full, tasks, 5) == []
    # 40 of 50 valid is exactly 80%: still judged (two tasks never started, but their baseline names them). 39 isn't.
    assert gate.incomplete({t: (5, 5) for t in sorted(tasks)[:8]}, full, tasks, 5) == []
    short = {t: (4, 4) for t in sorted(tasks)[:9]} | {"t9": (3, 3)}
    assert sum(n for _, n in short.values()) == 39
    assert gate.incomplete(short, full, tasks, 5) == [
        "incomplete: 39 of 50 planned trials are valid (under 80%): 0 attempts were excluded (excluded_by_cause in the report) and 0 ran on "
        "a fallback model"]
    # The reason says where the trials went: a run that fell back to another model has few excluded trials.
    fell_back = {t: (3, 3) for t in sorted(tasks)[:8]} | {t: (5, 5) for t in sorted(tasks)[8:]}
    assert gate.incomplete(fell_back, full, tasks, 5, excluded=1, fallback=15) == [
        "incomplete: 34 of 50 planned trials are valid (under 80%): 1 attempts were excluded (excluded_by_cause in the report) and 15 ran on "
        "a fallback model"]
    # A crashed harness: nothing valid. Without a baseline too, so it can't read as no_baseline and look harmless.
    assert gate.incomplete({}, {}, tasks, 5)[0].startswith("incomplete: 0 of 50")
    # Nothing shared with the baseline.
    assert gate.incomplete({"a": (5, 5)}, {"b": (5, 5)}, {"a", "b"}, 5) == [
        "incomplete: 5 of 10 planned trials are valid (under 80%): 0 attempts were excluded (excluded_by_cause in the report) and 0 ran on "
        "a fallback model",
        "incomplete: no task has valid trials in both this run and its baseline"]
    # Without attempts (a gate run by hand on an old run) only the shared-task check applies.
    assert gate.incomplete({"t0": (1, 1)}, full, tasks, None) == []
    assert gate.incomplete({"a": (1, 1)}, {"b": (1, 1)}, {"a", "b"}, None) == [
        "incomplete: no task has valid trials in both this run and its baseline"]


def test_pick_baseline():
    pb = gate.pick_baseline
    assert pb(["r5", "r4", "r3", "r2", "r1"], {"r4"}, set()) == ["r5", "r3", "r2"]
    assert pb(["r2", "r1", "r0", "r-1"], set(), {"r1"}) == ["r2", "r1"]
    assert pb(["r1", "r0", "r-1"], set(), {"r1"}) == ["r1"]
    assert pb(["r3", "r2", "r1"], {"r3"}, {"r1"}) == ["r2", "r1"]
    assert pb([], set(), set()) == []


def test_load_profile(tmp_path):
    good = tmp_path / "s.profile.yaml"
    good.write_text("work_types:\n  a: {weight: 2, tasks: [x-*]}\nanchors: [x-1]\nmax_context_increase: 0.1\n")
    assert gate.load_profile(good)["anchors"] == ["x-1"]
    for text in ("unknown: 1\n", "max_context_increase: -1\n", "max_context_increase: true\n", "- a\n", "work_types: {a: {weight: 0}}\n",
                 ":\n bad"):
        bad = tmp_path / "bad.profile.yaml"
        bad.write_text(text)
        with pytest.raises(ValueError):
            gate.load_profile(bad)


def test_shipped_profile_loads():
    from conftest import HARBOR_DIR
    for path in sorted(HARBOR_DIR.glob("suites/*.profile.yaml")):
        gate.load_profile(path)


# Named baselines (--baseline-run-ids, M16 PR-J slice 0): must share the must-match fields; the fields under test may differ.
def trial(run_id, task="t1", **over):
    row = {"run_id": run_id, "task_name": task, "suite_digest": "sd", "harness": "claude-code", "reasoning_effort": None,
           "harbor_version": "0.26.0", "model": "anthropic/c.cap_gateway.coding_default", "variant": None, "policy_digest": "pd",
           "harness_version": "2.1.312", "skills": ["release-notes@d1"], "mcp_servers": []}
    return {**row, **over}


RUN = [trial("job-2", "t1"), trial("job-2", "t2")]


def notes(found, named=("job-1",), unjudged=(), regressions=()):
    return gate.named_baseline_notes(RUN, found, list(named), set(unjudged), set(regressions))


def test_a_matching_named_baseline_has_no_gap_and_no_note():
    assert notes([trial("job-1", "t1"), trial("job-1", "t2")]) == ([], [])


@pytest.mark.parametrize("field, value, shown", [
    ("harness", "codex", "harness (\"codex\" vs \"claude-code\")"),
    ("reasoning_effort", "high", "reasoning_effort (\"high\" vs null)"),
    ("harbor_version", "0.25.1", "harbor_version (\"0.25.1\" vs \"0.26.0\")"),
    ("harbor_version", None, "harbor_version (recorded before labels.harbor_version existed)"),
])
def test_each_must_match_field_makes_the_verdict_incomplete(field, value, shown):
    gaps, _ = notes([trial("job-1", "t1", **{field: value}), trial("job-1", "t2", **{field: value})])
    assert len(gaps) == 1 and gaps[0].startswith("incomplete: named baseline job-1 differs from this run in ") and shown in gaps[0]
    assert "name one that does" in gaps[0]


def test_another_suite_or_a_partial_run_says_how_many_tasks():
    gaps, _ = notes([trial("job-1", "t1", suite_digest="other")])
    assert "suite_digest (1 tasks vs 2 here: another suite, or a run where a task never started)" in gaps[0]


def test_nulls_compare_equal():
    run = [trial("job-2", reasoning_effort=None, harbor_version=None)]
    assert gate.named_baseline_notes(run, [trial("job-1", reasoning_effort=None, harbor_version=None)], ["job-1"], set(), set()) == ([], [])


def test_a_mixed_named_run_differs():
    gaps, _ = notes([trial("job-1", "t1"), trial("job-1", "t2", harness="codex")])
    assert "harness (\"claude-code\", \"codex\" vs \"claude-code\")" in gaps[0]


def test_fields_under_test_may_differ_and_are_named():
    gaps, out = notes([trial("job-1", "t1", model="anthropic/c.cap_gateway.coding_fast", variant="skill:x@v1", skills=[]),
                       trial("job-1", "t2", model="anthropic/c.cap_gateway.coding_fast", variant="skill:x@v1", skills=[])])
    assert gaps == [] and out == ["compared with job-1, which differs in model, variant, skills"]


def test_a_named_run_with_no_trials_or_judged_incomplete_is_refused():
    gaps, _ = notes([trial("job-3")], named=["job-1", "job-3"], unjudged={"job-3"})
    assert gaps == ["incomplete: named baseline job-1 has no trials",
                    "incomplete: named baseline job-3 was judged incomplete, and an incomplete run is never a baseline"]


def test_a_named_regression_is_the_admins_choice_with_a_note():
    gaps, out = notes([trial("job-1", "t1"), trial("job-1", "t2")], regressions={"job-1"})
    assert gaps == [] and out == ["named baseline job-1 was judged a regression (not accepted); compared with it as asked"]


def test_two_named_runs_are_judged_one_by_one():
    gaps, _ = notes([trial("job-1", "t1"), trial("job-1", "t2"), trial("job-4", "t1", harness="codex")], named=["job-1", "job-4"])
    assert len(gaps) == 1 and "job-4" in gaps[0]


def test_token_checks_are_skipped_across_models():
    same = [trial("job-1")]
    other = [trial("job-1", model="anthropic/c.cap_gateway.coding_fast")]
    assert gate.models_differ(RUN, same) is None and gate.models_differ(RUN, []) is None
    assert gate.models_differ(RUN, other) == ("token checks skipped: the named baseline runs anthropic/c.cap_gateway.coding_fast, this run "
                                              "anthropic/c.cap_gateway.coding_default")


def test_the_gate_writes_unless_print_only(monkeypatch, capsys):
    import sys
    import types

    class Stop(Exception):
        pass

    def stop():
        raise Stop

    sql = types.ModuleType("pyspark.sql")
    sql.SparkSession = types.SimpleNamespace(builder=types.SimpleNamespace(getOrCreate=stop))
    sql.functions = types.ModuleType("pyspark.sql.functions")
    for name, module in (("mlflow", types.ModuleType("mlflow")), ("pyspark", types.ModuleType("pyspark")), ("pyspark.sql", sql),
                         ("pyspark.sql.functions", sql.functions)):
        monkeypatch.setitem(sys.modules, name, module)
    base = ["gate.py", "--run-id", "job-1", "--trials-table", "t", "--usage-view", "v", "--experiment", "e"]
    monkeypatch.setattr(sys, "argv", base)
    with pytest.raises(SystemExit) as e:
        gate.main()
    assert e.value.code == 2 and "--results-table is required unless --print-only" in capsys.readouterr().err
    monkeypatch.setattr(sys, "argv", [*base, "--print-only"])
    with pytest.raises(Stop):  # past the check, at the first table read
        gate.main()


# gate.main end to end on a fake Spark and MLflow that record every write: --print-only must write nothing.
class Pred:
    def __init__(self, test):
        self.test = test

    def __and__(self, other):
        return Pred(lambda r: self.test(r) and other.test(r))


class Col:
    def __init__(self, name, get=None, alias=None):
        self.name, self.get, self.alias_ = name, get or (lambda r: r.get(name)), alias

    def isin(self, values):
        return Pred(lambda r: self.get(r) in list(values))

    def eqNullSafe(self, value):
        return Pred(lambda r: self.get(r) == value)

    def getItem(self, key):
        return Col(key, lambda r: (self.get(r) or {}).get(key))

    def alias(self, name):
        return Col(name, self.get, name)


class Frame:
    def __init__(self, rows):
        self.rows = rows

    def where(self, pred):
        return Frame([r for r in self.rows if pred.test(r)])

    def select(self, *cols):
        cols = [Col(c) if isinstance(c, str) else c for c in cols]
        return Frame([{(c.alias_ or c.name): c.get(r) for c in cols} for r in self.rows])

    def collect(self):
        return [Row(**r, asDict=lambda r=r: dict(r)) for r in self.rows]


def fake_gate_env(monkeypatch, tables, logged_runs):
    import sys
    import types

    writes = []
    spark = types.SimpleNamespace(table=lambda name: Frame(tables[name]), conf=types.SimpleNamespace(set=lambda *a: None),
                                  catalog=types.SimpleNamespace(tableExists=lambda name: False),
                                  createDataFrame=lambda *a, **k: writes.append("createDataFrame"))
    sql = types.ModuleType("pyspark.sql")
    sql.SparkSession = types.SimpleNamespace(builder=types.SimpleNamespace(getOrCreate=lambda: spark))
    functions = types.ModuleType("pyspark.sql.functions")
    functions.col = Col
    sql.functions = functions
    mlflow = types.ModuleType("mlflow")
    mlflow.set_tracking_uri = lambda uri: None
    mlflow.get_experiment_by_name = lambda name: types.SimpleNamespace(experiment_id="e1")

    def search_runs(ids, filter_string, output_format):
        run = next((r for r in logged_runs if f"'{r}'" in filter_string), None)
        return [types.SimpleNamespace(info=types.SimpleNamespace(run_id=f"mlflow-{run}"), data=types.SimpleNamespace(tags={"harbor.run": run}))] if run else []

    mlflow.search_runs = search_runs
    for name in ("set_experiment", "start_run", "log_metrics", "set_tags", "log_dict"):
        setattr(mlflow, name, lambda *a, _n=name, **k: writes.append(_n))
    for name, module in (("mlflow", mlflow), ("pyspark", types.ModuleType("pyspark")), ("pyspark.sql", sql),
                         ("pyspark.sql.functions", functions)):
        monkeypatch.setitem(sys.modules, name, module)
    return writes


def usage_row(run_id, trial, task, reward):
    from datetime import datetime, timezone
    t = datetime(2026, 11, 22, tzinfo=timezone.utc)
    return {"run_id": run_id, "trial_id": f"{run_id}-{trial}", "trial_name": trial, "task_name": task, "suite": "suites/x.yaml",
            "suite_digest": "sd", "harness": "claude-code", "model": "anthropic/c.cap_gateway.coding_default", "reasoning_effort": None,
            "reward": reward, "reward_valid": True, "rewards": {"reward": reward}, "started_at": t, "finished_at": t, "recorded_at": t,
            "session_ids": [], "model_requests": 1, "output_tokens": 10, "gateway_output_tokens": 10, "input_tokens": 100,
            "destination_models": ["m"], "outcome": "passed" if reward else "failed", "model_400s": 0, "model_429s": 0, "model_5xxs": 0,
            "est_list_cost": 0.01}


def print_only(monkeypatch, capsys, **baseline):
    """gate.main with --print-only on job-2 (2 tasks × 3 trials, all passing) against the named baseline job-1, its fields overridden by
    baseline. Returns the printed report and the writes the fakes recorded."""
    import json
    import sys

    usage = [{**usage_row(run, f"{task}__{i}", task, 1.0), **(baseline if run == "job-1" else {})}
             for run in ("job-2", "job-1") for task in ("t1", "t2") for i in range(3)]
    trials = [{**trial(r["run_id"], r["task_name"], **({k: v for k, v in baseline.items() if k in ("suite_digest", "model")}
                                                       if r["run_id"] == "job-1" else {})),
               "trial_id": r["trial_id"], "labels": {"harbor_version": "0.26.0"}, "initial_context_tokens": 50,
               **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")}}
              for r in usage]
    writes = fake_gate_env(monkeypatch, {"v": usage, "t": trials}, logged_runs=["job-2"])
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-2", "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
                                      "--baseline-run-ids", "job-1", "--print-only", "--attempts", "3"])
    gate.main()
    out = capsys.readouterr().out
    # The report is the JSON block that starts on a line of its own, just before the print-only line.
    report = json.loads(out[("\n" + out).index("\n{\n"):out.index("\nprint-only: ")])
    assert f"print-only: job-2 would read {report['verdict']}; nothing written" in out
    return report, writes


def test_print_only_runs_the_whole_gate_and_writes_nothing(monkeypatch, capsys):
    report, writes = print_only(monkeypatch, capsys)
    assert writes == []
    assert report["verdict"] == "no_detectable_change" and report["baseline_run_ids"] == ["job-1"]
    assert not any(r.startswith("incomplete") for r in report["reasons"])
    assert {"metrics", "thresholds", "tasks"} <= set(report) and "gate/mde" in report["metrics"]


def test_a_named_baseline_of_another_suite_makes_the_verdict_incomplete_through_main(monkeypatch, capsys):
    report, writes = print_only(monkeypatch, capsys, suite_digest="other")
    assert writes == [] and report["verdict"] == "incomplete"
    assert report["reasons"][0].startswith("incomplete: named baseline job-1 differs from this run in suite_digest")


def test_a_named_baseline_on_another_model_skips_the_token_checks_through_main(monkeypatch, capsys):
    report, writes = print_only(monkeypatch, capsys, model="anthropic/c.cap_gateway.coding_fast")
    assert writes == [] and report["verdict"] != "incomplete"
    assert any(r.startswith("token checks skipped: the named baseline runs anthropic/c.cap_gateway.coding_fast") for r in report["reasons"])
    assert "compared with job-1, which differs in model" in report["reasons"] and not report["context"]


# The statistics (M16 PR-J J1): one level over tasks. Known answers from scipy 1.18.1 (permutation_test, t.ppf).
def test_differences_are_per_task_pass_rates_on_shared_tasks():
    assert gate.differences({"a": (4, 5), "b": (5, 5), "x": (1, 1)}, {"a": (15, 15), "b": (10, 15), "y": (1, 1)}) == {
        "a": pytest.approx(-0.2), "b": pytest.approx(1 / 3)}


def test_interval_is_a_t_interval_over_tasks():
    s = gate.interval([-0.2, -0.4, -0.2, -0.6, -0.2])
    assert s["tasks"] == 5 and s["delta"] == pytest.approx(-0.32) and s["se"] == pytest.approx(0.08)
    assert s["ci_low"] == pytest.approx(-0.32 - 2.776445 * 0.08) and s["ci_high"] == pytest.approx(-0.32 + 2.776445 * 0.08)
    assert s["mde"] == pytest.approx((2.776445 + 0.841621) * 0.08)
    assert gate.interval([0.0] * 4) == {"tasks": 4, "delta": 0.0, "ci_low": 0.0, "ci_high": 0.0, "se": 0.0, "mde": 0.0}
    assert gate.interval([0.3]) == {} and gate.interval([]) == {}
    assert gate.interval([-1.0, -1.0, -0.9])["ci_low"] >= -1.0


def test_t975_matches_scipy_and_falls_back_to_the_normal():
    assert gate.t975(1) == 12.706205 and gate.t975(10) == 2.228139 and gate.t975(30) == 2.042272 and gate.t975(100) == 1.983972
    assert gate.t975(101) == gate.Z_95 == 1.959964


@pytest.mark.parametrize("d, p", [
    ([-0.2, -0.4, -0.2, -0.6, -0.2], 0.031250),
    ([-0.2, 0.2, -0.4, -0.2, 0.0, -0.6, -0.2], 0.078125),
    ([0.2, 0.4, 0.2], 1.0),
    ([-0.4, -0.2, -0.2, -0.2, 0.2, -0.4], 0.078125),
])
def test_signflip_p_matches_scipy(d, p):
    assert gate.signflip_p(d, seed=1) == pytest.approx(p)


def test_signflip_p_draws_above_the_exact_limit_are_seeded_and_close(monkeypatch):
    d = [-0.2, -0.4, -0.2, 0.2, -0.6, -0.2, -0.4, 0.2, -0.2, -0.2]
    exact = gate.signflip_p(d, seed=1)
    monkeypatch.setattr(gate, "SIGNFLIP_EXACT_MAX", 5)
    drawn = gate.signflip_p(d, seed=9)
    assert drawn == gate.signflip_p(d, seed=9) and abs(drawn - exact) < 0.005
    assert gate.signflip_p([0.0, 0.0], seed=1) == 1.0


# The stable-task rule, now Broken on the ladder (same rule as before J1).
BASE15 = {t: (15, 15) for t in "abcd"}
DROP4 = {"a": (4, 5), "b": (5, 5), "c": (5, 5), "d": (5, 5)}


def test_stable_task_needs_two_failures_of_five():
    assert gate.stable_failures(DROP4, BASE15) == []
    assert gate.stable_failures({**DROP4, "a": (3, 5)}, BASE15) == ["a"]


def test_short_runs_break_on_every_attempt_failing():
    one = {"a": (0, 1), "b": (1, 1), "c": (1, 1), "d": (1, 1)}
    assert gate.stable_failures(one, BASE15) == ["a"]
    two = {"a": (1, 2), "b": (2, 2), "c": (2, 2), "d": (2, 2)}
    assert gate.stable_failures(two, BASE15) == []
    assert gate.stable_failures({**two, "a": (0, 2)}, BASE15) == ["a"]


def test_unstable_or_thin_baselines_are_not_stable_breaks():
    assert gate.stable_failures(DROP4, {**BASE15, "a": (14, 15)}) == []
    assert gate.stable_failures(DROP4, {t: (2, 2) for t in "abcd"}) == []


def test_anchors_two_bars():
    c, b = {"a": (3, 5), "b": (3, 5)}, {"a": (15, 15), "b": (15, 15)}
    assert gate.stable_failures(c, b) == ["a", "b"]
    assert gate.stable_failures(c, b, anchors={"a"}) == ["a"]
    assert gate.stable_failures({"a": (3, 5), "b": (0, 5)}, b, anchors={"a"}) == ["a", "b"]
    assert gate.stable_failures({"a": (5, 5), "b": (1, 5)}, b, anchors={"a"}) == []
    assert gate.stable_failures({"a": (5, 5), "b": (0, 1)}, b, anchors={"a"}) == []
    assert gate.stable_failures({"a": (3, 5), "b": (0, 5)}, b, anchors=set()) == ["b"]


# The ladder (M16 §3.2), first match wins, and the verdict column it maps to.
BASE40 = {f"t{i}": (15, 15) for i in range(40)}
DROP40 = {f"t{i}": (2, 5) if i < 20 else (5, 5) for i in range(40)}


def card(cand, base, **kw):
    args = dict(gaps=[], has_baseline=bool(base), hack_trials=0, stable_broken=gate.stable_failures(cand, base) if base else [],
                d=gate.differences(cand, base) if base else {}, seed=1, margin=0.10)
    return gate.ladder(**{**args, **kw})


def test_ladder_incomplete_rungs():
    c = card(DROP4, {})
    assert c["rung"] == "incomplete" and gate.legacy_verdict(c) == "no_baseline"
    c = card(DROP4, {}, gaps=["incomplete: 3 of 20 planned trials are valid"])
    assert c["rung"] == "incomplete" and gate.legacy_verdict(c) == "incomplete"
    c = card(DROP4, BASE15, gaps=["incomplete: named baseline job-1 has no trials"])
    assert gate.legacy_verdict(c) == "incomplete" and c["reasons"] == ["incomplete: named baseline job-1 has no trials"]
    c = card({"a": (4, 5)}, {"a": (15, 15)})
    assert c["rung"] == "incomplete" and "the interval needs 2" in c["reasons"][0]


def test_ladder_broken_on_a_hack_or_a_stable_task():
    c = card(DROP4, BASE15, hack_trials=2)
    assert c["rung"] == "broken" and gate.legacy_verdict(c) == "regression" and "a hack in 2 trials" in c["reasons"][0]
    c = card({**DROP4, "a": (3, 5)}, BASE15)
    assert c["rung"] == "broken" and c["reasons"] == ["stable tasks failed: a"]


def test_ladder_worse_on_the_sign_flip_test():
    c = card(DROP40, BASE40, stable_broken=[])
    assert c["rung"] == "worse" and gate.legacy_verdict(c) == "regression" and c["signflip_p"] < 0.05
    # 20 of 40 tasks drop from 15/15 to 2/5 (-0.6 each): a -30% mean; 20 differ, so the p is drawn, about 2^-20.
    assert c["reasons"][0].startswith("pass@1 -30.0% on 40 tasks: worse (sign-flip p = 1e-05, 20 tasks differ;")


def test_ladder_worse_when_the_interval_is_wholly_below_zero():
    # The verifier's case: 4 of 10 tasks go from passing to failing (not stable: 2 baseline trials each), 6 unchanged. The sign-flip test
    # can't reach p < 0.05 on 4 differing tasks, but the interval (about -0.77 to -0.03) is below 0, so the verdict is Worse.
    base = {f"t{i}": (2, 2) for i in range(10)}
    cand = {f"t{i}": (0, 2) if i < 4 else (2, 2) for i in range(10)}
    for margin in (None, 0.10):
        c = card(cand, base, margin=margin)
        assert c["rung"] == "worse" and gate.legacy_verdict(c) == "regression" and c["stats"]["ci_high"] < 0
        assert "the whole 95% interval is below 0; sign-flip p = 0.0625, 4 tasks differ" in c["reasons"][0]


def test_ladder_cannot_show_worse_on_fewer_than_five_differing_tasks():
    c = card(DROP4, BASE15)
    assert c["rung"] == "inconclusive" and gate.legacy_verdict(c) == "no_detectable_change"
    assert any("can't reach p < 0.05 on fewer than 5" in r for r in c["reasons"])


def test_ladder_no_breakage_without_a_margin_or_on_a_regression_suite():
    c = card(DROP4, BASE15, margin=None)
    assert c["rung"] == "no_breakage" and gate.legacy_verdict(c) == "no_detectable_change"
    assert any("amber: no margin set, so Safe can't be shown" in r for r in c["reasons"])
    assert card(DROP4, BASE15, kind="regression")["rung"] == "no_breakage"
    assert card(DROP40, BASE40, stable_broken=[], margin=None)["rung"] == "worse"


def test_ladder_safe_and_better():
    same = {f"t{i}": (5, 5) for i in range(40)}
    c = card(same, BASE40)
    assert c["rung"] == "safe" and not c["better"] and gate.legacy_verdict(c) == "no_detectable_change"
    c = card(same, DROP40)
    assert c["rung"] == "safe" and c["better"] and gate.legacy_verdict(c) == "improvement"
    assert c["reasons"][-1].endswith("better: the whole interval is above 0")


def test_legacy_verdict_maps_every_rung():
    for rung, word in (("not_tested", "incomplete"), ("incomplete", "incomplete"), ("broken", "regression"), ("worse", "regression"),
                       ("inconclusive", "no_detectable_change"), ("no_breakage", "no_detectable_change"), ("safe", "no_detectable_change")):
        assert gate.legacy_verdict({"rung": rung, "better": False}) == word
    assert set(gate.RUNGS) == {"not_tested", "incomplete", "broken", "worse", "inconclusive", "no_breakage", "safe"}
