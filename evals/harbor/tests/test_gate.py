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
