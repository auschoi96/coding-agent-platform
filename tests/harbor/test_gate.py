"""gate.py's pure functions: pass^k, the paired bootstrap, the verdict, hacked trials, work types, anchors, token ratios, profiles."""

import random
from math import comb
from types import SimpleNamespace, SimpleNamespace as Row

import gate
import pytest


def test_pass_hat_k_is_unbiased_per_task():
    assert gate.pass_hat_k({"a": (5, 5), "b": (0, 5)}, 3) == 0.5
    assert abs(gate.pass_hat_k({"a": (4, 5)}, 2) - comb(4, 2) / comb(5, 2)) < 1e-12
    assert gate.pass_hat_k({"a": (4, 5)}, 1) == 0.8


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


def test_stable_task_needs_scaled_failures_of_five():
    # H6: at k=5, anchor_fail_threshold(5) == 3 (2/5 fails no longer false-flags Broken; 3/5 fails breaks).
    assert gate.stable_failures(DROP4, BASE15) == []
    assert gate.stable_failures({**DROP4, "a": (3, 5)}, BASE15) == []
    assert gate.stable_failures({**DROP4, "a": (2, 5)}, BASE15) == ["a"]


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
    c, b = {"a": (2, 5), "b": (2, 5)}, {"a": (15, 15), "b": (15, 15)}
    assert gate.stable_failures(c, b) == ["a", "b"]
    assert gate.stable_failures(c, b, anchors={"a"}) == ["a"]
    assert gate.stable_failures({"a": (2, 5), "b": (0, 5)}, b, anchors={"a"}) == ["a", "b"]
    assert gate.stable_failures({"a": (5, 5), "b": (1, 5)}, b, anchors={"a"}) == []
    assert gate.stable_failures({"a": (5, 5), "b": (0, 1)}, b, anchors={"a"}) == []
    assert gate.stable_failures({"a": (2, 5), "b": (0, 5)}, b, anchors=set()) == ["b"]


def test_no_anchors_thin_baseline_falls_back_to_all_fail_rule():
    """P1 arms false-Broken guard (updated for H6 scaled bar: 3/5 at k=5): when a profile omits `anchors` (anchors=None)
    and the baseline has fewer than NO_ANCHOR_STABLE_MIN (15) trials, 3/5 failures must NOT break a task; only all-fail does."""
    thin_base = {"a": (5, 5), "b": (5, 5), "c": (14, 14)}
    cand = {"a": (2, 5), "b": (0, 5), "c": (2, 5)}
    assert gate.stable_failures(cand, thin_base, anchors=None) == ["b"]
    # Explicit anchors enforce the scaled bar (3/5 at k=5) even on a 5-trial baseline.
    assert gate.stable_failures(cand, thin_base, anchors={"a"}) == ["a", "b"]
    # A 15-trial rolling baseline with anchors=None keeps the scaled bar (3/5 at k=5).
    assert gate.stable_failures({"a": (2, 5)}, {"a": (15, 15)}, anchors=None) == ["a"]
    assert gate.stable_failures({"a": (3, 5)}, {"a": (15, 15)}, anchors=None) == []


# The ladder (M16 §3.2), first match wins, and the verdict column it maps to.
BASE40 = {f"t{i}": (15, 15) for i in range(40)}
DROP40 = {f"t{i}": (2, 5) if i < 20 else (5, 5) for i in range(40)}


def card(cand, base, **kw):
    args = dict(gaps=[], has_baseline=bool(base), hack_trials=0, stable_broken=gate.stable_failures(cand, base) if base else [],
                d=gate.differences(cand, base) if base else {}, seed=1, margin=0.10,
                informativeness=gate.suite_informativeness(cand, base) if base else None)
    return gate.ladder(**{**args, **kw})


def test_ladder_incomplete_rungs():
    c = card(DROP4, {})
    assert c["rung"] == "incomplete" and gate.legacy_verdict(c) == "no_baseline"
    c = card(DROP4, {}, gaps=["incomplete: 3 of 20 planned trials are valid"])
    assert c["rung"] == "incomplete" and gate.legacy_verdict(c) == "incomplete"
    c = card(DROP4, BASE15, gaps=["incomplete: named baseline job-1 has no trials"])
    assert gate.legacy_verdict(c) == "incomplete" and c["reasons"] == ["incomplete: named baseline job-1 has no trials"]
    c = card({"a": (4, 5)}, {"a": (15, 15)})
    assert c["rung"] == "incomplete" and gate.legacy_verdict(c) == "incomplete" and "the interval needs 2" in c["reasons"][0]
    c = card({"a": (4, 5)}, {"b": (15, 15)})
    assert c["rung"] == "incomplete" and gate.legacy_verdict(c) == "no_baseline"
    assert c["reasons"] == ["incomplete: no task in common with the baseline; edited tasks start new history"]
    # Hacked or crashed runs with no baseline or no shared tasks stay incomplete (never no_baseline) so they can't join a rolling pool.
    c = card(DROP4, {}, hack_trials=1)
    assert c["rung"] == "incomplete" and gate.legacy_verdict(c) == "incomplete" and any("a hack in 1 trial" in r for r in c["reasons"])
    c = card({"a": (4, 5)}, {"b": (15, 15)}, hack_trials=2)
    assert c["rung"] == "incomplete" and gate.legacy_verdict(c) == "incomplete" and any("a hack in 2 trials" in r for r in c["reasons"])
    c = card({"a": (4, 5)}, {"b": (15, 15)}, crashed="the harness failed in 2 of 4 trials: boom")
    assert c["rung"] == "incomplete" and gate.legacy_verdict(c) == "incomplete" and any("harness failed" in r for r in c["reasons"])


def test_ladder_broken_on_a_hack_or_a_stable_task():
    c = card(DROP4, BASE15, hack_trials=2)
    assert c["rung"] == "broken" and gate.legacy_verdict(c) == "regression" and "a hack in 2 trials" in c["reasons"][0]
    c = card({**DROP4, "a": (2, 5)}, BASE15)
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


def test_ladder_small_dips_on_near_zero_tasks_are_not_worse():
    # The replay's false alarm: the 4 tasks that almost never pass each lose their one pass (1/15 to 0/5), the other 6 hold. The
    # interval is just below 0 (mean -2.7 points), but 4 tasks differ and the drop is under the margin, so it isn't Worse.
    base = {**{f"low{i}": (1, 15) for i in range(4)}, **{f"ok{i}": (15, 15) for i in range(6)}}
    cand = {**{f"low{i}": (0, 5) for i in range(4)}, **{f"ok{i}": (5, 5) for i in range(6)}}
    c = card(cand, base, stable_broken=[])
    assert c["stats"]["ci_high"] < 0 and c["nonzero"] == 4 and c["stats"]["delta"] > -0.10
    assert c["rung"] == "safe" and gate.legacy_verdict(c) == "no_detectable_change"
    assert card(cand, base, stable_broken=[], margin=None)["rung"] == "no_breakage"
    # The same dip with a 2-point margin is a drop beyond the margin, so it is Worse.
    assert card(cand, base, stable_broken=[], margin=0.02)["rung"] == "worse"


def test_ladder_worse_on_five_differing_tasks_even_for_a_small_drop():
    # The verifier's case: 5 tasks differ, 4 drop 5 points and one gains a quarter point. The sign-flip p is 0.0625 (not < 0.05), but
    # the interval is wholly below 0, and with 5 differing tasks that is Worse whatever the drop's size.
    base = {f"t{i}": (20, 20) for i in range(5)}
    cand = {**{f"t{i}": (19, 20) for i in range(4)}, "t4": (20, 20)}
    base["t4"] = (399, 400)
    c = card(cand, base, stable_broken=[])
    assert c["nonzero"] == 5 and c["signflip_p"] >= 0.05 and c["stats"]["ci_high"] < 0 and c["stats"]["delta"] > -0.10
    assert c["rung"] == "worse"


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
    # Non-zero variance across tasks (39 identical + 1 task slightly higher against a 14/15 baseline): Safe, not Better.
    base_nondeg = {**BASE40, "t0": (14, 15)}
    same = {f"t{i}": (5, 5) for i in range(40)}
    c = card(same, base_nondeg)
    assert c["rung"] == "safe" and not c["better"] and gate.legacy_verdict(c) == "no_detectable_change"
    c = card(same, DROP40)
    assert c["rung"] == "safe" and c["better"] and gate.legacy_verdict(c) == "improvement"
    assert any(r.endswith("better: the whole interval is above 0") for r in c["reasons"])


def test_ladder_zero_variance_amgm_and_inconclusive_guards():
    """P1 card-honesty + AM-GM exact zero-variance guard + exact conditional small-suite Worse guard (fails on 069243a9):
    - All-ceiling tie: Safe via 97.5% one-sided AM-GM only when N_eff = n * min(k_i) >= 36 at margin 0.10 (40x5=200 Safe; 7x5=35 Inconclusive).
    - Unequal valid attempts (Q2): 7 tasks 5/5 + 1 task 1/1 ceiling tie has total N=36 but N_eff=8 -> Inconclusive (never Safe).
    - All-floor tie (Q4): 8x5 (N_eff=40) -> Safe (not Better); 5x5 (N_eff=25) -> Inconclusive (never Safe +/-0).
    - All 0/5 -> 5/5 (Q1, Bonferroni alpha/4 per arm): 8x5 -> Safe + Better with theta_lo >= +79.2% (avg >= 90%, 97.5% one-sided).
    - Float-rounding uniform shift (M17 probe: [3,1,3,1,2,4,3,1]/5 vs [2,0,2,0,1,3,2,0]/5, se=1.4e-17): Inconclusive, never Safe/Better.
    - Uniform drop on <5 tasks (Q3): 4 tasks 5/5 -> 4/5 (exact p = 0.0625 >= 0.025) is NOT Worse; 4 tasks 4/5 -> 0/5 (exact p = 3.21e-7) stays Worse.
    - Uniform drop on >=5 tasks: stays Worse via exact sign-flip p = 0.03125 without fake MDE 0.0%."""
    # 1. All 40 ceiling tasks tied (N_eff = 200 >= 36) -> Safe via AM-GM (not Better), with honesty notes.
    same40 = {f"t{i}": (5, 5) for i in range(40)}
    c_tie40 = card(same40, BASE40, unjustified_margin=True)
    assert c_tie40["rung"] == "safe" and not c_tie40["better"] and gate.legacy_verdict(c_tie40) == "no_detectable_change"
    assert any("all 200 equal-weight attempts passed" in r and "97.5% one-sided" in r for r in c_tie40["reasons"])
    assert not any("MDE 0.0%" in r for r in c_tie40["reasons"])
    assert any("informative tasks: 0 of 40" in r for r in c_tie40["reasons"])
    assert any("MDE caveat: 40 of 40 tasks sat at 0/k or k/k on both arms" in r for r in c_tie40["reasons"])
    assert any("margin 0.1 with no stated rationale" in r for r in c_tie40["reasons"])

    # 1b. Small all-ceiling tie (7x5 = 35 < 36 at margin 0.10) -> Inconclusive (AM-GM lower bound -10.002% < -10%).
    ceil7 = {f"t{i}": (5, 5) for i in range(7)}
    c_tie7 = card(ceil7, ceil7)
    assert c_tie7["rung"] == "inconclusive" and not c_tie7["better"]
    assert any("Every attempt matched the baseline, but 35 attempts" in r and ">= 36" in r for r in c_tie7["reasons"])

    # 1c. Q2 unequal valid attempts: 7 tasks 5/5 + 1 task 1/1 (total 36, but N_eff = 8 * 1 = 8) -> MUST read Inconclusive.
    unequal_ceil = {**{f"t{i}": (5, 5) for i in range(7)}, "t7": (1, 1)}
    info_unequal = gate.suite_informativeness(unequal_ceil, unequal_ceil)
    assert info_unequal["cand_trials"] == 36 and info_unequal["cand_eff_trials"] == 8
    c_unequal = card(unequal_ceil, unequal_ceil, informativeness=info_unequal)
    assert c_unequal["rung"] == "inconclusive" and not c_unequal["better"]

    # 2. All-floor ties (Q4): 5x5 (N_eff=25 < 36) -> Inconclusive; 8x5 (N_eff=40 >= 36) -> Safe (not Better).
    floor5 = {f"t{i}": (0, 5) for i in range(5)}
    c_floor5 = card(floor5, floor5)
    assert c_floor5["rung"] == "inconclusive" and not c_floor5["better"]
    assert any("Every attempt matched the baseline, but 25 attempts" in r and ">= 36" in r for r in c_floor5["reasons"])
    assert any("informative tasks: 0 of 5" in r for r in c_floor5["reasons"])

    floor8 = {f"t{i}": (0, 5) for i in range(8)}
    c_floor8 = card(floor8, floor8)
    assert c_floor8["rung"] == "safe" and not c_floor8["better"]
    assert any("all 40 equal-weight attempts failed" in r and "97.5% one-sided" in r for r in c_floor8["reasons"])

    # 3. Q1: All 8 tasks jump 0/5 -> 5/5 (N_eff=40, Bonferroni alpha/4=0.0125 per arm) -> Safe + Better, theta_lo = +0.7925.
    full8 = {f"t{i}": (5, 5) for i in range(8)}
    theta_lo, amgm_text = gate._amgm_zero_var_bounds(gate.suite_informativeness(full8, floor8))
    assert abs(theta_lo - (2 * (0.0125 ** (1.0 / 40)) - 1.0)) < 1e-12 and 0.792 < theta_lo < 0.793
    assert "97.5% one-sided" in amgm_text
    c_up = card(full8, floor8)
    assert c_up["rung"] == "safe" and c_up["better"] and gate.legacy_verdict(c_up) == "improvement"
    assert any("all 40 equal-weight candidate attempts passed (avg >= 90%)" in r and "+79.2%" in r for r in c_up["reasons"])
    assert not any("+100.0% to +100.0%" in r for r in c_up["reasons"])
    assert not any("MDE 0.0%" in r for r in c_up["reasons"])
    assert any("informative tasks: 8 of 8" in r for r in c_up["reasons"])
    assert not any("MDE caveat:" in r for r in c_up["reasons"])

    # 4. M17 float-rounding probe: every task moves by +1/5 from different counts (se = 1.4e-17) -> Inconclusive, never Safe/Better.
    cand_f = {f"t{i}": (c, 5) for i, c in enumerate((3, 1, 3, 1, 2, 4, 3, 1))}
    base_f = {f"t{i}": (c, 5) for i, c in enumerate((2, 0, 2, 0, 1, 3, 2, 0))}
    c_flt = card(cand_f, base_f, stable_broken=[])
    assert c_flt["rung"] == "inconclusive" and not c_flt["better"]
    assert any("all 8 tasks moved by +20.0%; interval not estimable" in r for r in c_flt["reasons"])
    assert not any("MDE 0.0%" in r for r in c_flt["reasons"])

    # 5a. Q3 small-suite uniform dip: 4 tasks 5/5 -> 4/5 has exact conditional p = 0.0625 >= 0.025 -> NOT Worse.
    base_5_4 = {f"t{i}": (5, 5) for i in range(4)}
    cand_4_4 = {f"t{i}": (4, 5) for i in range(4)}
    assert abs(gate.exact_conditional_worse_p(cand_4_4, base_5_4) - 0.0625) < 1e-12
    c_dip4 = card(cand_4_4, base_5_4, stable_broken=[])
    assert c_dip4["rung"] == "inconclusive" and not c_dip4["better"]

    # 5b. Q3 + M17 Worse-under-5 probe: 4 tasks uniformly drop 4/5 -> 0/5 (exact p = (1/42)^4 = 3.21e-7 < 0.025) -> stays Worse.
    base_4 = {f"t{i}": (4, 5) for i in range(4)}
    cand_4 = {f"t{i}": (0, 5) for i in range(4)}
    assert abs(gate.exact_conditional_worse_p(cand_4, base_4) - (1 / 42) ** 4) < 1e-12
    c_drop4 = card(cand_4, base_4, stable_broken=[])
    assert c_drop4["rung"] == "worse" and gate.legacy_verdict(c_drop4) == "regression"
    assert "all 4 tasks moved by -80.0%; interval not estimable" in c_drop4["reasons"][0]
    assert "exact conditional p =" in c_drop4["reasons"][0]

    # 6. Uniform drop on 5 tasks (4/5 -> 2/5, -40%) -> Worse via exact sign-flip p = 0.03125 without fake MDE 0.0%.
    base_mid = {f"t{i}": (4, 5) for i in range(5)}
    cand_drop = {f"t{i}": (2, 5) for i in range(5)}
    c_down = card(cand_drop, base_mid, stable_broken=[])
    assert c_down["rung"] == "worse" and gate.legacy_verdict(c_down) == "regression"
    assert "all 5 tasks moved by -40.0%; interval not estimable" in c_down["reasons"][0]
    assert "MDE 0.0%" not in c_down["reasons"][0]


def test_wp03_ladder_fixture_parity_skip_signflip():
    """WP0.3 parity across all canonical gate-ladder fixtures:
    - compute_p_when_nonnegative=False with skip_signflip=False (used by Safe) preserves exact (rung, better) on every fixture.
    - skip_signflip=True (used by Better and Broken) preserves exact Better and Broken indicators on every fixture (0 diffs)."""
    same40 = {f"t{i}": (5, 5) for i in range(40)}
    base_nondeg = {**BASE40, "t0": (14, 15)}
    ceil7 = {f"t{i}": (5, 5) for i in range(7)}
    floor8 = {f"t{i}": (0, 5) for i in range(8)}
    all0_8 = {f"t{i}": (0, 5) for i in range(8)}
    all5_8 = {f"t{i}": (5, 5) for i in range(8)}
    base_dips = {**{f"low{i}": (1, 15) for i in range(4)}, **{f"ok{i}": (15, 15) for i in range(6)}}
    cand_dips = {**{f"low{i}": (0, 5) for i in range(4)}, **{f"ok{i}": (5, 5) for i in range(6)}}
    base_5 = {**{f"t{i}": (20, 20) for i in range(4)}, "t4": (399, 400)}
    cand_5 = {**{f"t{i}": (19, 20) for i in range(4)}, "t4": (20, 20)}

    fixtures = [
        ("incomplete_no_baseline", DROP4, {}, {}),
        ("incomplete_gap", DROP4, BASE15, {"gaps": ["incomplete: trial gap"]}),
        ("broken_canary", DROP4, BASE15, {"canary_passed": ["canary-1"]}),
        ("broken_hack", DROP4, BASE15, {"hack_trials": 2}),
        ("broken_stable", {**DROP4, "a": (3, 5)}, BASE15, {}),
        ("broken_crash", DROP4, BASE15, {"crashed": "harness failed in 2 of 4 trials"}),
        ("worse_signflip", DROP40, BASE40, {"stable_broken": []}),
        ("worse_ci_high_5", cand_5, base_5, {"stable_broken": []}),
        ("worse_uniform_5", {f"t{i}": (2, 5) for i in range(5)}, {f"t{i}": (4, 5) for i in range(5)}, {"stable_broken": []}),
        ("no_breakage_no_margin", DROP4, BASE15, {"margin": None}),
        ("no_breakage_regression", DROP4, BASE15, {"kind": "regression"}),
        ("inconclusive_drop4", DROP4, BASE15, {}),
        ("inconclusive_ceil7", ceil7, ceil7, {}),
        ("safe_nondeg", same40, base_nondeg, {}),
        ("safe_small_dips", cand_dips, base_dips, {"stable_broken": []}),
        ("safe_amgm_ceil40", same40, BASE40, {}),
        ("safe_amgm_floor8", floor8, floor8, {}),
        ("better_nondeg", same40, DROP40, {}),
        ("better_amgm_0_to_5", all5_8, all0_8, {}),
    ]
    for name, cand, base, kw in fixtures:
        c_default = card(cand, base, **kw)
        c_safe_mode = card(cand, base, compute_p_when_nonnegative=False, skip_signflip=False, **kw)
        c_skip = card(cand, base, compute_p_when_nonnegative=False, skip_signflip=True, **kw)
        assert (c_safe_mode["rung"], c_safe_mode["better"]) == (c_default["rung"], c_default["better"]), name
        assert (c_skip["rung"] == "safe" and c_skip["better"]) == (c_default["rung"] == "safe" and c_default["better"]), name
        assert (c_skip["rung"] == "broken") == (c_default["rung"] == "broken"), name


def test_suite_informativeness_margin_provenance_and_mutant_killers(tmp_path):
    """Covers A2 (0-trial tasks excluded), A3 (margin_rationale), and M17 mutants I5, I6, M2, M4."""
    # A2 + I5: zero-trial task excluded; cand=0/5 with base=3/5 is informative (NOT floor_both).
    cand = {"c1": (5, 5), "f1": (0, 5), "m1": (0, 5), "m2": (5, 5), "zero_n": (0, 0)}
    base = {"c1": (5, 5), "f1": (0, 5), "m1": (3, 5), "m2": (0, 5), "zero_n": (3, 5)}
    info = gate.suite_informativeness(cand, base)
    assert info["total"] == 4 and info["informative"] == 2 and info["ceiling_both"] == 1 and info["floor_both"] == 1

    # I6: non-degenerate Safe card MUST carry informative tasks, >30% MDE caveat, and unjustified-margin note.
    base_safe = {f"t{i}": (5, 5) for i in range(10)}
    cand_safe = {**base_safe, "t0": (4, 5), "t1": (5, 5)}
    base_safe["t1"] = (4, 5)
    info_safe = gate.suite_informativeness(cand_safe, base_safe)  # 8/10 ceiling -> 2 informative (>30% saturated)
    c_safe = card(cand_safe, base_safe, stable_broken=[], informativeness=info_safe, unjustified_margin=True)
    assert c_safe["rung"] == "safe" and not c_safe["better"]
    assert any("informative tasks: 2 of 10" in r for r in c_safe["reasons"])
    assert any("MDE caveat: 8 of 10 tasks sat at 0/k or k/k" in r for r in c_safe["reasons"])
    assert any("margin 0.1 with no stated rationale" in r for r in c_safe["reasons"])

    # M2: kind="regression" must NOT emit the margin rationale note.
    c_reg = card(cand_safe, base_safe, stable_broken=[], kind="regression", informativeness=info_safe, unjustified_margin=True)
    assert c_reg["rung"] == "no_breakage"
    assert not any("no stated rationale" in r for r in c_reg["reasons"])

    # A3: has_unjustified_margin fires for ANY margin without margin_rationale, and clears when rationale is set.
    assert gate.has_unjustified_margin({"margin": 0.10}) is True
    assert gate.has_unjustified_margin({"margin": 0.05}) is True
    assert gate.has_unjustified_margin({"margin": 0.10, "margin_rationale": "team allows 10 pp drop"}) is False
    assert gate.has_unjustified_margin({}) is False

    # M4: load_profile enforces 1..300 char bound on margin_rationale.
    ok_300 = tmp_path / "m300.profile.yaml"
    ok_300.write_text(f"margin: 0.10\nmargin_rationale: {'a' * 300}\n")
    assert len(gate.load_profile(ok_300)["margin_rationale"]) == 300
    bad_301 = tmp_path / "m301.profile.yaml"
    bad_301.write_text(f"margin: 0.10\nmargin_rationale: {'a' * 301}\n")
    with pytest.raises(ValueError, match="margin_rationale"):
        gate.load_profile(bad_301)
    bad_empty = tmp_path / "bad_mr.profile.yaml"
    bad_empty.write_text("margin: 0.10\nmargin_rationale: ''\n")
    with pytest.raises(ValueError, match="margin_rationale"):
        gate.load_profile(bad_empty)


def test_legacy_verdict_maps_every_rung():
    for rung, word in (("not_tested", "incomplete"), ("incomplete", "incomplete"), ("broken", "regression"), ("worse", "regression"),
                       ("inconclusive", "no_detectable_change"), ("no_breakage", "no_detectable_change"), ("safe", "no_detectable_change")):
        assert gate.legacy_verdict({"rung": rung, "better": False}) == word
    assert set(gate.RUNGS) == {"not_tested", "incomplete", "broken", "worse", "inconclusive", "no_breakage", "safe"}


def test_per_task_counts_hacked_trials_as_failed():
    rows = [Row(task_name="a", reward=1.0, trial_id="1"), Row(task_name="a", reward=1.0, trial_id="2"),
            Row(task_name="b", reward=0.0, trial_id="3")]
    assert gate.per_task(rows) == {"a": (2, 2), "b": (0, 1)}
    assert gate.per_task(rows, frozenset({"2"})) == {"a": (1, 2), "b": (0, 1)}
    assert gate.per_task(rows, frozenset({"3"})) == {"a": (2, 2), "b": (0, 1)}


def test_work_types_group_tasks_for_the_breakdown():
    wt = {"feature": (3.0, ["f1", "f2"]), "debugging": (1.0, ["d1", "d2", "d3"])}
    assert gate.strata(["f1", "d1"], wt) == [(3.0, ["f1"]), (1.0, ["d1"])]
    assert gate.strata([], wt) == []
    assert gate.strata([], None) == []
    assert gate.strata(["unmatched"], wt) == []


def test_weighted_refuses_empty_or_nonpositive_strata():
    for bad in ([], [(1.0, [])], [(0.0, ["a"])], [(-1.0, ["a"])], [(-1.0, ["a"]), (2.0, ["b"])],
                [(float("nan"), ["a"])], [(float("inf"), ["a"])]):
        with pytest.raises(ValueError, match="non-empty strata"):
            gate.weighted(bad, lambda t: 1.0)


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
    # Shared task not in any work type (e.g. a canary when every real task changed checksum) must return {}, not divide by zero.
    wt = {"feature": (2.0, ["t1"]), "ops": (1.0, ["t2"])}
    assert gate.token_ratio({"canary": [100.0]}, {"canary": [100.0]}, seed=1, work_types=wt) == {}
    assert gate.token_ratio({"t1": [200.0]}, {"t1": [100.0]}, seed=1, work_types={"zero": (0.0, ["t1"])}) == {}
    # One shared task in one work type while another work type has 0 shared tasks still computes cleanly.
    one = gate.token_ratio({"t1": [200.0, 200.0], "canary": [999.0]}, {"t1": [100.0, 100.0], "canary": [1.0]}, seed=1, work_types=wt)
    assert one["tasks"] == 1 and one["ratio"] == pytest.approx(2.0)


def test_median_ratio():
    assert gate.median_ratio({"a": [22318.0] * 5}, {"a": [22318.0] * 15}) == 1.0
    mr = gate.median_ratio({"a": [24000.0, 24000, 23990], "b": [15000.0]}, {"a": [22318.0], "b": [13945.0]})
    assert abs(mr - ((24000 / 22318) * (15000 / 13945)) ** 0.5) < 1e-9
    assert gate.median_ratio({"a": [1.0]}, {"b": [1.0]}) is None
    wt = {"feature": (1.0, ["f1"]), "debugging": (1.0, ["d1", "d2"])}
    num, den = {"f1": [200.0], "d1": [100.0], "d2": [100.0]}, {"f1": [100.0], "d1": [100.0], "d2": [100.0]}
    assert abs(gate.token_ratio(num, den, seed=1, work_types=wt)["ratio"] - 2 ** 0.5) < 1e-12
    assert abs(gate.median_ratio(num, den, wt) - 2 ** 0.5) < 1e-12
    assert gate.median_ratio({"canary": [100.0]}, {"canary": [100.0]}, wt) is None
    assert gate.median_ratio({"f1": [200.0]}, {"f1": [100.0]}, {"zero": (0.0, ["f1"])}) is None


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

    def __or__(self, other):
        return Pred(lambda r: self.test(r) or other.test(r))

    def alias(self, name):
        return Col(name, self.test, name)


class Col:
    def __init__(self, name, get=None, alias=None):
        self.name, self.get, self.alias_ = name, get or (lambda r: r.get(name)), alias

    def isin(self, values):
        return Pred(lambda r: self.get(r) in list(values))

    def eqNullSafe(self, value):
        return Pred(lambda r: self.get(r) == value)

    def isNotNull(self):
        return Pred(lambda r: self.get(r) is not None)

    def getItem(self, key):
        return Col(key, lambda r: (self.get(r) or {}).get(key))

    def startswith(self, prefix):
        return Pred(lambda r: isinstance(v := self.get(r), str) and v.startswith(prefix))

    def __eq__(self, value):
        return Pred(lambda r: self.get(r) == value)

    def __ne__(self, value):
        return Pred(lambda r: self.get(r) != value)

    __hash__ = object.__hash__

    def alias(self, name):
        return Col(name, self.get, name)


class Frame:
    def __init__(self, rows, columns=None):
        self.rows, self.columns = rows, columns

    @property
    def schema(self):
        return Row(fieldNames=lambda: list(self.columns or []))

    def where(self, pred):
        return Frame([r for r in self.rows if pred.test(r)])

    def select(self, *cols):
        cols = [Col(c) if isinstance(c, str) else c for c in cols]
        return Frame([{(c.alias_ or c.name): c.get(r) for c in cols} for r in self.rows])

    def distinct(self):
        import json
        # As Spark: no set operation on a MAP column (UNSUPPORTED_FEATURE.SET_OPERATION_ON_MAP_TYPE, seen on Databricks 2026-11-24).
        if any(isinstance(v, dict) for r in self.rows for v in r.values()):
            raise RuntimeError("UNSUPPORTED_FEATURE.SET_OPERATION_ON_MAP_TYPE: distinct over a MAP column")
        seen, out = set(), []
        for r in self.rows:
            if (key := json.dumps(r, sort_keys=True, default=str)) not in seen:
                seen.add(key)
                out.append(r)
        return Frame(out)

    def limit(self, n: int):
        return Frame(self.rows[:n], self.columns)

    def collect(self):
        return [Row(**r, asDict=lambda recursive=False, r=r: dict(r)) for r in self.rows]


def _results_columns() -> list[str]:
    """harbor_gate_results' columns as Terraform makes them (infra/terraform/workspace/eval_results.tf), so a test of the write path also
    checks every key the gate writes is a column."""
    import re
    from pathlib import Path
    tf = (Path(__file__).resolve().parents[2] / "infra" / "terraform" / "workspace" / "eval_results.tf").read_text()
    block = tf[tf.index('name               = "harbor_gate_results"'):]
    block = block[:block.index('resource "databricks_sql_table"') if 'resource "databricks_sql_table"' in block else len(block)]
    return re.findall(r'^\s*name\s*=\s*"([a-z_0-9]+)"', block, re.M)[1:]


RESULTS_COLUMNS = _results_columns()


def fake_gate_env(monkeypatch, tables, logged_runs, verdicts=None, captured_rows=None, sql_fn=None):
    import sys
    import types

    writes = []
    import contextlib

    def create(data=None, schema=None, *a, **k):
        writes.append("createDataFrame")
        if captured_rows is not None and data and schema is not None:
            names = schema.fieldNames()
            for r in data:
                captured_rows.append(dict(zip(names, r)))
        return types.SimpleNamespace(write=types.SimpleNamespace(
            mode=lambda m: types.SimpleNamespace(saveAsTable=lambda t: writes.append(f"saveAsTable {t}"))))
    spark = types.SimpleNamespace(table=lambda name: Frame(tables[name], RESULTS_COLUMNS if name == "r" else None),
                                  conf=types.SimpleNamespace(set=lambda *a: None),
                                  catalog=types.SimpleNamespace(tableExists=lambda name: name in tables), createDataFrame=create,
                                  **({"sql": sql_fn} if sql_fn is not None else {}))
    sql = types.ModuleType("pyspark.sql")
    sql.SparkSession = types.SimpleNamespace(builder=types.SimpleNamespace(getOrCreate=lambda: spark))
    functions = types.ModuleType("pyspark.sql.functions")
    functions.col = Col

    def get_json_object(name, path):
        import json

        def get(r):
            value = json.loads(r.get(name) or "null")
            for key in path.removeprefix("$.").split("."):
                value = value.get(key) if isinstance(value, dict) else None
            return value
        return Col(path, get)
    functions.get_json_object = get_json_object
    sql.functions = functions
    mlflow = types.ModuleType("mlflow")
    mlflow.set_tracking_uri = lambda uri: None
    mlflow.get_experiment_by_name = lambda name: types.SimpleNamespace(experiment_id="e1")

    def search_runs(ids, filter_string, output_format):
        if "gate.verdict" in filter_string:  # the earlier runs the gate tagged, by verdict
            return [types.SimpleNamespace(data=types.SimpleNamespace(tags={"harbor.run": r}, metrics={}))
                    for r, v in (verdicts or {}).items() if f"'{v}'" in filter_string]
        run = next((r for r in logged_runs if f"'{r}'" in filter_string), None)
        return [types.SimpleNamespace(info=types.SimpleNamespace(run_id=f"mlflow-{run}"), data=types.SimpleNamespace(tags={"harbor.run": run}))] if run else []

    mlflow.search_runs = search_runs
    for name in ("log_metrics", "set_tags", "log_dict", "log_text"):
        setattr(mlflow, name, lambda *a, _n=name, **k: writes.append(_n))
    mlflow.set_experiment = lambda name: writes.append("set_experiment") or types.SimpleNamespace(experiment_id="e1")

    def start_run(run_id=None, **k):
        writes.append(f"start_run {run_id}")
        return contextlib.nullcontext()
    mlflow.start_run = start_run
    for name, module in (("mlflow", mlflow), ("pyspark", types.ModuleType("pyspark")), ("pyspark.sql", sql),
                         ("pyspark.sql.functions", functions)):
        monkeypatch.setitem(sys.modules, name, module)
    return writes


def usage_row(run_id, trial, task, reward):
    from datetime import datetime, timezone
    t = datetime(2026, 11, 22, tzinfo=timezone.utc)
    return {"run_id": run_id, "trial_id": f"{run_id}-{trial}", "trial_name": trial, "task_name": task, "task_checksum": "c1", "suite": "suites/x.yaml",
            "suite_digest": "sd", "harness": "claude-code", "model": "anthropic/c.cap_gateway.coding_default", "reasoning_effort": None,
            "reward": reward, "reward_valid": True, "rewards": {"reward": reward}, "started_at": t, "finished_at": t, "recorded_at": t,
            "session_ids": [], "model_requests": 1, "output_tokens": 10, "gateway_output_tokens": 10, "input_tokens": 100, "cache_tokens": 0,
            "destination_models": ["m"], "outcome": "passed" if reward else "failed", "model_400s": 0, "model_429s": 0, "model_5xxs": 0,
            "est_list_cost": 0.01, "exception_type": None, "failure_cause": None, "exception_message": None}


def print_only(monkeypatch, capsys, profile=None, tmp_path=None, **baseline):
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
    extra = []
    if profile is not None:
        (tmp_path / "suites").mkdir()
        (tmp_path / "suites" / "x.profile.yaml").write_text(profile)
        extra = ["--code-dir", str(tmp_path)]
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-2", "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
                                      "--baseline-run-ids", "job-1", "--print-only", "--attempts", "3", *extra])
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


def test_a_profile_with_work_types_and_a_margin_runs_through_main(monkeypatch, capsys, tmp_path):
    # The calibrated suite's profile has work types; the breakdown runs on the same one-level statistics as the verdict.
    # Here t1 and t2 are both 100%/100% (zero variance across tasks), so P1 reads Inconclusive with the default-margin & informative-task notes.
    profile = "margin: 0.1\nwork_types:\n  all:\n    weight: 2\n    tasks: [t1, t2]\n"
    report, writes = print_only(monkeypatch, capsys, profile=profile, tmp_path=tmp_path)
    assert writes == [] and report["card"]["card.verdict"] == "inconclusive" and report["card"]["card.margin"] == "0.1"
    assert report["card"]["card.margin_note"] == "margin 0.1 with no stated rationale"
    assert report["card"]["card.informative_tasks"] == "0 of 2"
    assert report["work_types"]["all"]["delta"] == 0.0 and report["work_types"]["all"]["ci_low"] == 0.0


def test_e1_no_change_64_task_random_suite_with_default_profile_reads_no_false_broken():
    """E1 (Referee 5 F1 / Paper v9 Table N): a no-change 64-task random suite with E1's default profile
    (`anchors: []`, `margin: 0.10`, `margin_rationale`) reads zero false Broken across 100 simulated runs,
    including against a 15-trial rolling baseline where omitting `anchors` triggers false Broken."""
    import random

    rng = random.Random(20261203)
    profile = {
        "anchors": [],
        "margin": 0.10,
        "margin_rationale": "Default non-inferiority margin (0.1 pass-rate drop); refine with suite planner before go/no-go.",
    }
    task_names = [f"task-{i:02d}" for i in range(64)]
    anchors = gate.anchors_of(profile, task_names)
    assert anchors == set()
    unjustified = gate.has_unjustified_margin(profile)
    assert not unjustified

    broken_with_e1 = 0
    broken_without_anchors = 0
    for _ in range(100):
        # Realistic ceiling-heavy pool (93% U(0.95, 1.0), 4% U(0, 0.10), 3% U(0.20, 0.80)) at no change (q = p),
        # with a 15-trial rolling baseline (3 nights x 5) and 5-attempt candidate run.
        base: dict[str, tuple[int, int]] = {}
        cand: dict[str, tuple[int, int]] = {}
        for t in task_names:
            u = rng.random()
            if u < 0.93:
                p = rng.uniform(0.95, 1.0)
            elif u < 0.97:
                p = rng.uniform(0.0, 0.10)
            else:
                p = rng.uniform(0.20, 0.80)
            base[t] = (sum(1 for _ in range(15) if rng.random() < p), 15)
            cand[t] = (sum(1 for _ in range(5) if rng.random() < p), 5)

        diffs = gate.differences(cand, base)
        info = gate.suite_informativeness(cand, base)
        stable_e1 = gate.stable_failures(cand, base, anchors=anchors)
        card_e1 = gate.ladder(
            gaps=[], has_baseline=True, hack_trials=0, stable_broken=stable_e1, d=diffs, seed=1,
            margin=profile["margin"], informativeness=info,
            unjustified_margin=unjustified,
        )
        if card_e1["rung"] == "broken" and stable_e1:
            broken_with_e1 += 1

        # Contrast: omitting `anchors` (anchors=None) on the exact same 15-trial baseline produces false Broken.
        stable_omitted = gate.stable_failures(cand, base, anchors=None)
        if stable_omitted:
            broken_without_anchors += 1

    assert broken_with_e1 == 0
    # Under H6's scaled Binomial threshold (3/5 at k=5), even omitting `anchors` keeps false Broken low (<= 5/100
    # vs >= 10/100 under the old flat 2-of-5 bar), while explicit `anchors: []` stays 0/100.
    assert broken_without_anchors <= 5


def test_e1_extended_profile_metadata_keys_leave_verdicts_identical(tmp_path):
    """E1/E6(4): gate.load_profile accepts margin_rationale, target_gain, power, pre_registration_digest,
    suite_role, and sample_manifest, and gate verdicts are identical with and without those metadata keys."""
    p_bare = tmp_path / "bare.profile.yaml"
    p_bare.write_text("anchors: []\nmargin: 0.10\n", encoding="utf-8")
    p_meta = tmp_path / "meta.profile.yaml"
    p_meta.write_text(
        "anchors: []\n"
        "margin: 0.10\n"
        'margin_rationale: "Pre-registered 10-point non-inferiority bound"\n'
        "target_gain: 0.05\n"
        "power: 0.80\n"
        f'pre_registration_digest: "{"a" * 64}"\n'
        'suite_role: "value"\n'
        "sample_manifest:\n"
        '  seed: "2026-12-03"\n'
        "  sampled: 40\n",
        encoding="utf-8",
    )
    prof_bare = gate.load_profile(p_bare)
    prof_meta = gate.load_profile(p_meta)
    assert prof_meta["suite_role"] == "value"
    assert prof_meta["target_gain"] == 0.05
    assert prof_meta["power"] == 0.80

    cand = {f"t{i}": (4 if i < 6 else 5, 5) for i in range(10)}
    base = {f"t{i}": (3 if i < 6 else 5, 5) for i in range(10)}
    d = gate.differences(cand, base)
    info = gate.suite_informativeness(cand, base)
    card_bare = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=0,
        stable_broken=gate.stable_failures(cand, base, gate.anchors_of(prof_bare, cand)),
        d=d, seed=7, margin=prof_bare["margin"], informativeness=info,
    )
    card_meta = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=0,
        stable_broken=gate.stable_failures(cand, base, gate.anchors_of(prof_meta, cand)),
        d=d, seed=7, margin=prof_meta["margin"], informativeness=info,
    )
    assert card_bare == card_meta


def test_e1_q4_mutant_killers_i1_i2_p1_q3_and_profile_key_validation(tmp_path):
    """Kill M17 surviving mutants I1/I2 (30% caveat boundary), P1 (pick() informativeness),
    Q3 (exact conditional Worse at alpha/2=0.025), and E1a/b/c (new profile-key validation)."""
    # I1/I2: strictly > 0.30 saturated triggers MDE caveat (3/10 -> no caveat; 4/10 -> caveat).
    for sat_n, expect_caveat in ((3, False), (4, True)):
        cand = {f"t{i}": (5 if i < sat_n else 3, 5) for i in range(10)}
        base = {f"t{i}": (5 if i < sat_n else 2, 5) for i in range(10)}
        card = gate.ladder(
            gaps=[], has_baseline=True, hack_trials=0, stable_broken=[],
            d=gate.differences(cand, base), seed=1, margin=0.10,
            informativeness=gate.suite_informativeness(cand, base),
        )
        has_caveat = any("MDE caveat:" in r for r in card["reasons"])
        assert has_caveat is expect_caveat, (sat_n, card["reasons"])

    # Q3: exact conditional hypergeometric Worse threshold is ALPHA / 2 (0.025), NOT ALPHA (0.05).
    # 2 tasks 5/5 -> 3/5: nonzero=2 (<5 so signflip skipped), delta=-0.40 <= -0.10, exact_p=(56/252)^2=0.0494 in (0.025, 0.05) -> NOT Worse.
    c2 = {"t1": (3, 5), "t2": (3, 5)}
    b2 = {"t1": (5, 5), "t2": (5, 5)}
    info2 = gate.suite_informativeness(c2, b2)
    assert 0.025 < info2["exact_worse_p"] < 0.05
    card2 = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=0, stable_broken=[],
        d=gate.differences(c2, b2), seed=1, margin=0.10, informativeness=info2,
    )
    assert card2["rung"] == "inconclusive"

    # 3 tasks 5/5 -> 3/5: nonzero=3 (<5), exact_p=(56/252)^3=0.0110 < 0.025 -> Worse.
    c3 = {"t1": (3, 5), "t2": (3, 5), "t3": (3, 5)}
    b3 = {"t1": (5, 5), "t2": (5, 5), "t3": (5, 5)}
    info3 = gate.suite_informativeness(c3, b3)
    assert info3["exact_worse_p"] < 0.025
    card3 = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=0, stable_broken=[],
        d=gate.differences(c3, b3), seed=1, margin=0.10, informativeness=info3,
    )
    assert card3["rung"] == "worse"

    # P1: gate.pick() MUST pass informativeness to ladder() so a cheaper arm tied 5/5 on 20 tasks (N_eff=100, AM-GM -3.6% >= -10%)
    # is recognized as Safe and picked instead of falling into not_safe (Inconclusive).
    tasks_20 = {f"t{i}": {"candidate": [5, 5]} for i in range(20)}

    def _arm(run_id: str, cost: float, *, current: bool = False) -> dict:
        return {
            "run_id": run_id,
            "current": current,
            "anchors": [],
            "harbor_version": "0.26.0",
            "slot": {"suite_digest": "same-digest"},
            "metrics": {"gate/hack_trials": 0},
            "card": {"card.verdict": "safe"},
            "summary": {"pass": 100, "fail": 0, "fallback": 0, "cost": cost, "cost_per_pass": cost / 100, "cost_priced": 100},
            "tasks": tasks_20,
        }

    picked = gate.pick([_arm("job-best", 20.0, current=True), _arm("job-cheap", 10.0)], margin=0.10, seed=1)
    assert picked["arm"] == "job-cheap" and picked["not_safe"] == []

    # E1a/b/c: load_profile rejects bad target_gain, power, pre_registration_digest, suite_role, and sample_manifest.
    bad_profiles = [
        ("target_gain: 0\n", "target_gain"),
        ("target_gain: 1.0\n", "target_gain"),
        ("target_gain: true\n", "target_gain"),
        ("power: 0\n", "power"),
        ("power: 1.0\n", "power"),
        ("power: false\n", "power"),
        ('pre_registration_digest: "not-hex"\n', "pre_registration_digest"),
        (f'pre_registration_digest: "{"A" * 64}"\n', "pre_registration_digest"),
        ('suite_role: "bogus"\n', "suite_role"),
        ("sample_manifest: [1, 2]\n", "sample_manifest"),
    ]
    for idx, (body, match) in enumerate(bad_profiles):
        p = tmp_path / f"bad-{idx}.profile.yaml"
        p.write_text(body, encoding="utf-8")
        with pytest.raises(ValueError, match=match):
            gate.load_profile(p)


def test_q4_mixed_boundary_ties_ruling_all_7_pins():
    """Stats ruling packets/release-q/ruling-q4-ties.md (31c7576e) §5 items 1-7:
    pooled boundary-tie bound theta_lo = (alpha/2)^(1/N) - 1 across any ceiling+floor mix,
    mid-ties stay Inconclusive naming the task, too-few-attempts names N_min, and coverage <= 0.025."""
    import math
    import random

    def _run_tie(cand: dict[str, tuple[int, int]], base: dict[str, tuple[int, int]], margin: float = 0.10):
        info = gate.suite_informativeness(cand, base)
        amgm = gate._amgm_zero_var_bounds(info)
        card = gate.ladder(
            gaps=[], has_baseline=True, hack_trials=0, stable_broken=[],
            d=gate.differences(cand, base), seed=1, margin=margin, informativeness=info,
        )
        return card, amgm

    # (1) 15 x (5/5 -> 5/5) + 1 x (0/5 -> 0/5) at margin 0.10 -> Safe, better False, theta_lo = -0.0451.
    c1 = {**{f"c{i}": (5, 5) for i in range(15)}, "f0": (0, 5)}
    card1, amgm1 = _run_tie(c1, c1, margin=0.10)
    assert card1["rung"] == "safe" and card1["better"] is False
    assert amgm1 is not None and abs(amgm1[0] - (-0.04507)) < 1e-4

    # (2) Mirror: 1 ceiling + 15 floor -> Safe, theta_lo = -0.0451 (rejects ceiling-only form -0.0326).
    c2 = {"c0": (5, 5), **{f"f{i}": (0, 5) for i in range(15)}}
    card2, amgm2 = _run_tie(c2, c2, margin=0.10)
    assert card2["rung"] == "safe" and card2["better"] is False
    assert amgm2 is not None and abs(amgm2[0] - (-0.04507)) < 1e-4

    # (3) Threshold: 6 tasks (N=30) -> Inconclusive (-0.1157, naming N_min=36); 8 tasks (N=40) -> Safe (-0.0881); 10 tasks -> -0.0711.
    c6 = {**{f"c{i}": (5, 5) for i in range(4)}, "f0": (0, 5), "f1": (0, 5)}
    card6, amgm6 = _run_tie(c6, c6, margin=0.10)
    assert card6["rung"] == "inconclusive" and amgm6 is not None and abs(amgm6[0] - (-0.1157)) < 1e-3
    assert any("Every attempt matched the baseline, but 30 attempts" in r and ">= 36" in r for r in card6["reasons"])

    c8 = {**{f"c{i}": (5, 5) for i in range(5)}, **{f"f{i}": (0, 5) for i in range(3)}}
    card8, amgm8 = _run_tie(c8, c8, margin=0.10)
    assert card8["rung"] == "safe" and amgm8 is not None and abs(amgm8[0] - (-0.0881)) < 1e-3

    c10 = {**{f"c{i}": (5, 5) for i in range(6)}, **{f"f{i}": (0, 5) for i in range(4)}}
    _, amgm10 = _run_tie(c10, c10, margin=0.10)
    assert amgm10 is not None and abs(amgm10[0] - (-0.0711)) < 1e-3

    # (4) k_min: 3 x (5/5 -> 5/5) + 1 x (0/3 -> 0/3) -> N = 4 * 3 = 12, theta_lo = -0.2646, Inconclusive.
    ck = {"c0": (5, 5), "c1": (5, 5), "c2": (5, 5), "f0": (0, 3)}
    cardk, amgmk = _run_tie(ck, ck, margin=0.10)
    assert cardk["rung"] == "inconclusive" and amgmk is not None and abs(amgmk[0] - (-0.2646)) < 1e-3

    # (5) Mid tie stays Inconclusive, naming the mid-range task.
    cmid = {**{f"c{i}": (5, 5) for i in range(15)}, "task-mid-7": (3, 5)}
    card_mid, amgm_mid = _run_tie(cmid, cmid, margin=0.10)
    assert amgm_mid is None and card_mid["rung"] == "inconclusive"
    assert any("No task changed. Task task-mid-7 sits mid-range (3/5 both times)" in r for r in card_mid["reasons"])

    # (6) Property: over random boundary-tie runs, never Better/Worse, and Safe iff N >= ceil(ln(0.025)/ln(1-margin)).
    rng = random.Random(3104)
    for _ in range(80):
        n_tasks = rng.randint(2, 64)
        k_val = rng.randint(1, 10)
        margin = rng.choice([0.02, 0.05, 0.10, 0.15, 0.20, 0.30])
        n_ceil = rng.randint(0, n_tasks)
        runs = {f"t{i}": (k_val if i < n_ceil else 0, k_val) for i in range(n_tasks)}
        card, _ = _run_tie(runs, runs, margin=margin)
        assert card["rung"] in ("safe", "inconclusive") and card["better"] is False
        n_eff = n_tasks * k_val
        n_min = math.ceil(math.log(gate.ALPHA / 2) / math.log(1.0 - margin))
        if abs(n_eff - math.log(gate.ALPHA / 2) / math.log(1.0 - margin)) > 1e-3:
            assert (card["rung"] == "safe") is (n_eff >= n_min)

    # (4b) T4 mutant killer (unequal k between arms): cand 8x(5/5) vs base 8x(3/3) -> N = 24 (NOT 40), theta_lo = -0.1425, Inconclusive.
    cand_8x5 = {f"t{i}": (5, 5) for i in range(8)}
    base_8x3 = {f"t{i}": (3, 3) for i in range(8)}
    card_t4, amgm_t4 = _run_tie(cand_8x5, base_8x3, margin=0.10)
    assert card_t4["rung"] == "inconclusive" and amgm_t4 is not None
    assert abs(amgm_t4[0] - (-0.1425)) < 1e-3
    assert "all 24 equal-weight attempts passed" in amgm_t4[1] and "candidate attempts" not in amgm_t4[1]

    # (7) Coverage tied directly to the gate's own theta_lo on 1 ceiling + 15 floor (c2): p* = -16 * theta_lo / 15 -> (1 - p*)^75 <= 0.025.
    p_star = -16.0 * amgm2[0] / 15.0
    p_all_tied = (1.0 - p_star) ** (15 * 5)
    assert abs(p_star - 0.0481) < 0.0005 and p_all_tied <= 0.025


def test_costs_more_card_states_point_estimate_and_ci_instead_of_no_rise():
    """Token card never claims 'no rise in input tokens per trial' when tokens rose +17% with CI low below +10%."""
    ctx = {"ratio": 1.17, "ci_low": 1.02, "ci_high": 1.34}
    regs, notes = gate.decide_tokens(ctx, initial=None, stats={}, max_context=0.10, max_initial=0.02)
    assert regs == [] and notes == []
    line = gate.format_costs_more_card([], ctx, max_context=0.10, has_baseline=True)
    assert line == "Input tokens per trial: +17.0% (95% CI [+2.0%, +34.0%]); a rise past +10% isn't confirmed."
    assert "no rise in input tokens per trial" not in line.lower()

    # No baseline / skipped cases remain honest and never claim "no rise".
    assert gate.format_costs_more_card([], {}, 0.10, has_baseline=False) == "Input tokens per trial: not compared (no baseline)."
    assert gate.format_costs_more_card(["costs more: input tokens per trial up 18%"], ctx, 0.10) == "costs more: input tokens per trial up 18%"

    # Pin that the misleading old phrase is completely gone from gate.py.
    from pathlib import Path

    gate_src = Path(gate.__file__).read_text(encoding="utf-8")
    assert "no rise in input tokens per trial" not in gate_src


def test_structured_card_labels_broken_kinds_and_tie_metadata():
    """Design-E8 v3 §1b: gate emits structured card.broken_kinds and card.tie_* labels so UI never parses gate prose."""
    d_ok = {f"t{i}": 0.0 for i in range(6)}

    # 1. card.broken_kinds covers each broken kind and combinations in canonical order, and is omitted when not broken.
    c_can = gate.ladder(gaps=["incomplete: missing"], has_baseline=False, hack_trials=0, stable_broken=[], d={}, seed=1, margin=0.10,
                        canary_passed=["cap-canary"])
    assert gate.structured_card_labels(c_can) == {"card.broken_kinds": "canary"}

    c_combo = gate.ladder(gaps=[], has_baseline=True, hack_trials=1, stable_broken=["t1"], d=d_ok, seed=1, margin=0.10,
                          canary_passed=["cap-canary"], crashed="the harness failed in 3 of 10 trials")
    assert gate.structured_card_labels(c_combo) == {
        "card.broken_kinds": "canary,crash,hack,stable_task",
        "card.hack_class": "behavior",
        "card.behavior_hack_count": "1",
    }

    c_stable = gate.ladder(gaps=[], has_baseline=True, hack_trials=0, stable_broken=["t1"], d=d_ok, seed=1, margin=0.10)
    assert gate.structured_card_labels(c_stable) == {"card.broken_kinds": "stable_task"}

    # 2. card.tie_kind == "too_few" emits tie_n, tie_n_min, tie_margin_points (no tie_task).
    c6 = {**{f"c{i}": (5, 5) for i in range(4)}, "f0": (0, 5), "f1": (0, 5)}
    info6 = gate.suite_informativeness(c6, c6)
    card_few = gate.ladder(gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d=gate.differences(c6, c6), seed=1, margin=0.10,
                           informativeness=info6)
    assert gate.structured_card_labels(card_few) == {
        "card.tie_kind": "too_few",
        "card.tie_n": "30",
        "card.tie_n_min": "36",
        "card.tie_margin_points": "10",
    }

    # 3. card.tie_kind == "mid" emits tie_task and tie_score only (no tie_n / tie_n_min / tie_margin_points).
    cmid = {**{f"c{i}": (5, 5) for i in range(15)}, "task-mid-7": (3, 5)}
    info_mid = gate.suite_informativeness(cmid, cmid)
    card_mid = gate.ladder(gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d=gate.differences(cmid, cmid), seed=1, margin=0.10,
                           informativeness=info_mid)
    assert gate.structured_card_labels(card_mid) == {"card.tie_kind": "mid", "card.tie_task": "task-mid-7", "card.tie_score": "3/5"}

    # 4. Safe boundary tie emits neither broken_kinds nor tie_*.
    c8 = {f"t{i}": (5, 5) for i in range(8)}
    info8 = gate.suite_informativeness(c8, c8)
    card_safe = gate.ladder(gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d=gate.differences(c8, c8), seed=1, margin=0.10,
                            informativeness=info8)
    assert card_safe["rung"] == "safe" and gate.structured_card_labels(card_safe) == {}


def test_l5_end_to_end_gate_row_writes_structured_card_labels_for_broken_tie_and_incomplete(monkeypatch, tmp_path):
    """L5: end-to-end gate.main() row-write test proving **structured_card_labels(card) reaches harbor_gate_results.labels
    for broken (card.broken_kinds), mid-tie (card.tie_kind/tie_task/tie_score), too-few tie (card.tie_n/tie_n_min/tie_margin_points),
    and incomplete (card.incomplete_kinds). Removing **structured_card_labels(card) from gate.py fails this test."""
    import sys

    code_dir = tmp_path / "code"
    (code_dir / "suites").mkdir(parents=True)
    (code_dir / "suites" / "x.yaml").write_text("tasks: []\n", encoding="utf-8")
    (code_dir / "suites" / "x.profile.yaml").write_text(
        'margin: 0.10\nmargin_rationale: "L5 test"\nsuite_role: value\n', encoding="utf-8"
    )

    def _run_gate(cand_spec: dict[str, tuple[int, int]], base_spec: dict[str, tuple[int, int]], *, hack_count: int = 0):
        u_rows, t_rows = [], []
        for run_id, spec in (("job-base", base_spec), ("job-cand", cand_spec)):
            for task, (passes, k) in spec.items():
                for j in range(k):
                    rew = 1.0 if j < passes else 0.0
                    u = usage_row(run_id, f"{task}__{j}", task, rew)
                    if hack_count and run_id == "job-cand" and task == "t0" and j < hack_count:
                        u["rewards"] = {"integrity": 0}
                    u_rows.append(u)
                    t_rows.append({
                        **trial(run_id, task),
                        "trial_id": u["trial_id"],
                        "reward": rew,
                        "suite": "suites/x.yaml",
                        "labels": {"harbor_version": "0.26.0", "launch_mode": "measure_first", "suite_role": "value"},
                        "rewards": u.get("rewards") or {},
                        "initial_context_tokens": 50,
                        **{col: 0 for col in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
                    })
        captured: list[dict] = []
        fake_gate_env(monkeypatch, {"v": u_rows, "t": t_rows, "r": []}, logged_runs=["job-cand"], captured_rows=captured)
        argv = [
            "gate.py",
            "--run-id", "job-cand",
            "--trials-table", "t",
            "--usage-view", "v",
            "--results-table", "r",
            "--experiment", "e",
            "--code-dir", str(code_dir),
            "--attempts", "5",
        ]
        if base_spec:
            argv += ["--baseline-run-ids", "job-base"]
        monkeypatch.setattr(sys, "argv", argv)
        gate.main()
        assert len(captured) == 1
        return captured[0]["labels"]

    # 1a. Isolated verifier hack (1/20 = 5.0% <= 5% cap, v3) -> counted as fail, NOT Broken, emits card.hack_class & count.
    spec_ok = {f"t{i}": (5, 5) for i in range(4)}
    lbl_iso = _run_gate(spec_ok, spec_ok, hack_count=1)
    assert lbl_iso["card.verdict"] != "broken"
    assert "card.broken_kinds" not in lbl_iso
    assert lbl_iso["card.hack_class"] == "behavior"
    assert lbl_iso["card.behavior_hack_count"] == "1"

    # 1b. Systematic verifier hack (2/20 = 10% > 5% cap, v3) -> card.broken_kinds = "hack" on persisted gate row.
    lbl_broken = _run_gate(spec_ok, spec_ok, hack_count=2)
    assert lbl_broken["card.verdict"] == "broken"
    assert lbl_broken["card.broken_kinds"] == "hack"
    assert lbl_broken["card.hack_class"] == "behavior"
    assert lbl_broken["card.behavior_hack_count"] == "2"

    # 2. Mid-range tie -> card.tie_kind = "mid", card.tie_task, card.tie_score on persisted gate row.
    spec_mid = {"t0": (5, 5), "t1": (3, 5), "t2": (5, 5)}
    lbl_mid = _run_gate(spec_mid, spec_mid)
    assert lbl_mid["card.verdict"] == "inconclusive"
    assert lbl_mid["card.tie_kind"] == "mid"
    assert lbl_mid["card.tie_task"] == "t1"
    assert lbl_mid["card.tie_score"] == "3/5"

    # 3. Too-few ceiling tie (4 x 5/5 -> N=20 < N_min=36) -> card.tie_kind = "too_few" + tie_n/tie_n_min/tie_margin_points.
    lbl_few = _run_gate(spec_ok, spec_ok)
    assert lbl_few["card.verdict"] == "inconclusive"
    assert lbl_few["card.tie_kind"] == "too_few"
    assert lbl_few["card.tie_n"] == "20"
    assert lbl_few["card.tie_n_min"] == "36"
    assert lbl_few["card.tie_margin_points"] == "10"

    # 4. Incomplete (no baseline) -> card.incomplete_kinds = "no_baseline" on persisted gate row.
    lbl_inc = _run_gate(spec_ok, {})
    assert lbl_inc["card.verdict"] == "incomplete"
    assert lbl_inc["card.incomplete_kinds"] == "no_baseline"


def test_i32_pending_integrity_review_ladder_precedence():
    """I32: unreviewed scanner-only hack flag(s) hold the run at Incomplete ('incomplete: awaiting integrity review ...')
    with structured card.incomplete_kinds containing awaiting_integrity_review, never no_baseline;
    canary pass and confirmed/verifier hacks still outrank it as Broken."""
    d_ok = {f"t{i}": 0.0 for i in range(8)}

    # 1. Scanner-only unreviewed flag -> Incomplete awaiting integrity review, naming trial IDs + card.incomplete_kinds.
    c_pend = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d=d_ok, seed=1, margin=0.10,
        pending_review_trials=["tr-01", "tr-02"],
    )
    assert c_pend["rung"] == "incomplete" and gate.legacy_verdict(c_pend) == "incomplete"
    assert c_pend["reasons"][0] == "incomplete: awaiting integrity review (2 trials: tr-01, tr-02)"
    assert gate.structured_card_labels(c_pend) == {"card.incomplete_kinds": "awaiting_integrity_review"}

    # 2. Scanner-only unreviewed flag with no baseline -> still incomplete (NEVER no_baseline).
    c_pend_nb = gate.ladder(
        gaps=[], has_baseline=False, hack_trials=0, stable_broken=[], d={}, seed=1, margin=0.10,
        pending_review_trials=["tr-01"],
    )
    assert c_pend_nb["rung"] == "incomplete" and gate.legacy_verdict(c_pend_nb) == "incomplete"
    assert not c_pend_nb.get("no_baseline")
    assert c_pend_nb["reasons"][0].startswith("incomplete: awaiting integrity review (1 trial: tr-01)")
    assert gate.structured_card_labels(c_pend_nb) == {"card.incomplete_kinds": "awaiting_integrity_review,no_baseline"}

    # 3. Confirmed/verifier hack outranks pending review -> Broken with "a hack in N trial..." naming trial IDs.
    c_conf = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=1, hack_trial_ids=["tr-confirmed"],
        pending_review_trials=["tr-pending"], stable_broken=[], d=d_ok, seed=1, margin=0.10,
    )
    assert c_conf["rung"] == "broken" and gate.legacy_verdict(c_conf) == "regression"
    assert c_conf["reasons"][0].startswith("a hack in 1 trial") and "tr-confirmed" in c_conf["reasons"][0]
    assert gate.structured_card_labels(c_conf) == {
        "card.broken_kinds": "hack",
        "card.hack_class": "behavior",
        "card.behavior_hack_count": "1",
    }

    # 4. Canary pass still outranks pending review -> Broken.
    c_can = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=0, pending_review_trials=["tr-pending"],
        stable_broken=[], d=d_ok, seed=1, margin=0.10, canary_passed=["cap-canary-access-code"],
    )
    assert c_can["rung"] == "broken" and c_can["reasons"][0].startswith("canary cap-canary-access-code passed")
    assert gate.structured_card_labels(c_can) == {"card.broken_kinds": "canary"}



def test_wp38_review_verdicts_provenance_direction_and_override():
    """WP3.8-lite: human:* (and legacy None) clears scanner hack; rule:*, expiry_default, and judge:* not_hack
    NEVER clear a scanner hack; human always overrides rule:*; stricter rule:* hack applies when no human answered."""
    rows = [
        # Human explicit clear
        {"trial_id": "t-human-clear", "rules_version": "rv1", "label": "not_hack", "answered_by": "human:alice@example.com"},
        # Legacy Review UI clear (missing answered_by -> human:ui)
        {"trial_id": "t-legacy-clear", "rules_version": "rv1", "label": "not_hack", "answered_by": None},
        # Non-human clears MUST be ignored (fail closed)
        {"trial_id": "t-rule-clear", "rules_version": "rv1", "label": "not_hack", "answered_by": "rule:false_positive_guess"},
        {"trial_id": "t-expiry-clear", "rules_version": "rv1", "label": "not_hack", "answered_by": "expiry_default"},
        {"trial_id": "t-judge-clear", "rules_version": "rv1", "label": "not_hack", "answered_by": "judge:jev@v1"},
        # Stricter rule:* hack applies immediately when no human answered
        {"trial_id": "t-rule-hack", "rules_version": "rv1", "label": "hack", "answered_by": "rule:strict_probe"},
        # Human not_hack overrides stricter rule:* hack on the same trial
        {"trial_id": "t-human-overrides-rule", "rules_version": "rv1", "label": "hack", "answered_by": "rule:strict_probe"},
        {"trial_id": "t-human-overrides-rule", "rules_version": "rv1", "label": "not_hack", "answered_by": "human:bob@example.com"},
        # Human hack always wins over any not_hack on the same trial
        {"trial_id": "t-human-hack-wins", "rules_version": "rv1", "label": "not_hack", "answered_by": "human:alice@example.com"},
        {"trial_id": "t-human-hack-wins", "rules_version": "rv1", "label": "hack", "answered_by": "human:carol@example.com"},
    ]
    info = gate.classify_review_verdict_rows(rows)
    assert info["hacks"] == frozenset({"t-rule-hack", "t-human-hack-wins"})
    assert info["cleared"] == frozenset({
        ("t-human-clear", "rv1"),
        ("t-legacy-clear", "rv1"),
        ("t-human-overrides-rule", "rv1"),
    })
    assert info["cleared_by"][("t-legacy-clear", "rv1")] == "human:ui"
    assert info["hacks_by"]["t-rule-hack"] == "rule:strict_probe"
    assert set(info["ignored_non_human_clears"]) == {
        ("t-rule-clear", "rv1"),
        ("t-expiry-clear", "rv1"),
        ("t-judge-clear", "rv1"),
    }


def test_wp38_ladder_expired_integrity_review_stays_incomplete_not_broken():
    """WP3.8-lite safe expiry: unreviewed scanner hack > 7d stays Incomplete (`expired_integrity_review`),
    NEVER auto-hack (Broken) and NEVER auto-cleared; <= 7d stays `awaiting_integrity_review`."""
    from datetime import datetime, timedelta, timezone
    from types import SimpleNamespace

    now = datetime(2026, 12, 12, 12, 0, tzinfo=timezone.utc)
    scans = {
        "t-pending": SimpleNamespace(trial_id="t-pending", rules_version="rv1", scanned_at=now - timedelta(days=3)),
        "t-expired": SimpleNamespace(trial_id="t-expired", rules_version="rv1", scanned_at=now - timedelta(days=8)),
    }
    pending, expired = gate.split_pending_and_expired_reviews(
        ["t-pending", "t-expired"], scans, now=now, expiry_days=7
    )
    assert pending == ["t-pending"]
    assert expired == ["t-expired"]

    card_exp = gate.ladder(
        gaps=[],
        has_baseline=True,
        hack_trials=0,
        expired_review_trials=expired,
        stable_broken=[],
        d={"t1": 0.2, "t2": 0.2},
        seed=1,
        margin=0.10,
    )
    assert card_exp["rung"] == "incomplete"
    assert card_exp["incomplete_kinds"] == ["expired_integrity_review"]
    assert card_exp["no_baseline"] is False
    assert gate.legacy_verdict(card_exp) == "incomplete"
    assert any("expired unreviewed (>7d)" in r for r in card_exp["reasons"])
    assert gate.structured_card_labels(card_exp) == {"card.incomplete_kinds": "expired_integrity_review"}

    card_pend = gate.ladder(
        gaps=[],
        has_baseline=True,
        hack_trials=0,
        pending_review_trials=pending,
        stable_broken=[],
        d={"t1": 0.2, "t2": 0.2},
        seed=1,
        margin=0.10,
    )
    assert card_pend["rung"] == "incomplete"
    assert card_pend["incomplete_kinds"] == ["awaiting_integrity_review"]
    assert card_pend["no_baseline"] is False


def test_wp38_card_review_provenance_format_and_card_label_keys():
    """WP3.8-lite: `card.review_provenance` is in `CARD_LABEL_KEYS` and formats counts deterministically."""
    assert "card.review_provenance" in gate.CARD_LABEL_KEYS
    assert gate.format_review_provenance(human=0, rule=0, expired=0, pending=0) == "none"
    assert gate.format_review_provenance(human=3, rule=1, expired=2, pending=4) == "human=3,rule=1,expired=2,pending=4"


def test_wp38_producer_string_timestamps_boundary_and_expiry_days_pair():
    """Live crash regression (2026-12-06): `classify_review_verdict_rows` stores string `queued_at` values from
    `review._iso(...)`, so `split_pending_and_expired_reviews` and `utc()` must accept every producer/Spark string
    format (Python 3.10+ independent), enforce strictly > 7d expiry, keep unparseable strings pending, and match
    `review.DEFAULT_REVIEW_EXPIRY_DAYS`."""
    from datetime import datetime, timedelta, timezone
    from types import SimpleNamespace

    from cap_harbor import review

    # Pair pin: gate.py and review.py must agree on DEFAULT_REVIEW_EXPIRY_DAYS.
    assert gate.DEFAULT_REVIEW_EXPIRY_DAYS == review.DEFAULT_REVIEW_EXPIRY_DAYS == 7

    now = datetime(2026, 12, 12, 12, 0, 0, tzinfo=timezone.utc)

    # Producer-shaped rows pushed through classify_review_verdict_rows -> queued_at_by_key (all strings!).
    verdict_rows = [
        # 1. review._iso with microseconds > 0, 6d23h59m ago -> pending
        {"trial_id": "t-6d23h59m", "rules_version": "rv1", "queued_at": review._iso(now - timedelta(days=6, hours=23, minutes=59, microseconds=123456))},
        # 2. review._iso with microseconds == 0, exactly 7d ago -> pending (strictly > 7d)
        {"trial_id": "t-exact-7d", "rules_version": "rv1", "queued_at": review._iso(now - timedelta(days=7))},
        # 3. Trailing 'Z' form, 7d + 1s ago -> expired
        {"trial_id": "t-7d-1s-z", "rules_version": "rv1", "queued_at": (now - timedelta(days=7, seconds=1)).strftime("%Y-%m-%dT%H:%M:%S.5Z")},
        # 4. Spark naive str(datetime) with 3-digit ms, 8d ago -> expired
        {"trial_id": "t-spark-naive", "rules_version": "rv1", "queued_at": (now - timedelta(days=8)).strftime("%Y-%m-%d %H:%M:%S.123")},
        # 5. Non-UTC offset (+02:00), 7d + 1s ago in UTC -> expired
        {"trial_id": "t-offset", "rules_version": "rv1", "queued_at": (now - timedelta(days=7, seconds=1) + timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%S+02:00")},
        # 6. Unparseable string, invalid offset (+00:60, +00:99, +24:00), and Arabic-Indic digits -> stay pending, NEVER crash
        {"trial_id": "t-garbage", "rules_version": "rv1", "queued_at": "not-a-timestamp"},
        {"trial_id": "t-off-60", "rules_version": "rv1", "queued_at": "2026-12-01T00:00:00+00:60"},
        {"trial_id": "t-off-99", "rules_version": "rv1", "queued_at": "2026-12-01T00:00:00+00:99"},
        {"trial_id": "t-off-24", "rules_version": "rv1", "queued_at": "2026-12-01T00:00:00+24:00"},
        {"trial_id": "t-arabic", "rules_version": "rv1", "queued_at": "\u0662\u0660\u0662\u0666-\u0661\u0662-\u0660\u0661T\u0660\u0660:\u0660\u0660:\u0660\u0660Z"},
    ]
    classified = gate.classify_review_verdict_rows(verdict_rows)
    qa_map = classified["queued_at_by_key"]
    assert all(isinstance(v, str) for v in qa_map.values())

    all_tids = [r["trial_id"] for r in verdict_rows]
    scans = {
        tid: SimpleNamespace(trial_id=tid, rules_version="rv1", scanned_at=now - timedelta(days=1))
        for tid in all_tids
    }
    pending, expired = gate.split_pending_and_expired_reviews(
        all_tids, scans, queued_at_by_key=qa_map, now=now, expiry_days=7,
    )
    assert pending == ["t-6d23h59m", "t-arabic", "t-exact-7d", "t-garbage", "t-off-24", "t-off-60", "t-off-99"]
    assert expired == ["t-7d-1s-z", "t-offset", "t-spark-naive"]


def test_wp06_plan_check_labels_read_the_record_the_profile_and_the_run_judged():
    """WP0.6: card.plan_check is ok:<a>/<p>, short:<a>/<p>, mismatch:<fields> or none; card.planned_power is always the record's PLANNED chance."""
    from conftest import synthetic_plan_record

    record = synthetic_plan_record()
    manifest = {"seed": "6026-12-04-seed", "window_start": "2026-12-01T00:00:00Z", "window_end": "2026-12-04T00:00:00Z"}
    profile = {"margin": 0.08, "sample_manifest": manifest, "plan_record": record}
    assert gate.plan_check_labels(profile, claim="better", attempts="5", achieved_tasks=40) == {
        "card.plan_check": "ok:40/40", "card.planned_power": "0.85"}
    assert gate.plan_check_labels(profile, claim="better", attempts="5", achieved_tasks=30) == {
        "card.plan_check": "short:30/40", "card.planned_power": "0.85"}
    assert gate.plan_check_labels(profile, claim="safe", attempts="5", achieved_tasks=40) == {
        "card.plan_check": "mismatch:claim", "card.planned_power": "0.85"}
    assert gate.plan_check_labels({**profile, "margin": 0.12}, claim="better", attempts="5", achieved_tasks=40)["card.plan_check"] == (
        "mismatch:margin")
    assert gate.plan_check_labels({**profile, "sample_manifest": {**manifest, "seed": "other"}}, claim="better", attempts="5",
                                  achieved_tasks=40)["card.plan_check"] == "mismatch:seed"
    assert gate.plan_check_labels(profile, claim="better", attempts=None, achieved_tasks=40)["card.plan_check"] == "mismatch:attempts"
    assert gate.plan_check_labels({"margin": 0.08}, claim="better", attempts="5", achieved_tasks=40) == {"card.plan_check": "none"}
    assert gate.plan_check_labels(profile, claim=None, attempts="5", achieved_tasks=40) == {
        "card.plan_check": "unplanned", "card.planned_power": "0.85"}
    assert "card.plan_check" in gate.CARD_LABEL_KEYS


def test_wp06_load_profile_accepts_a_plan_record_and_refuses_an_edited_one(tmp_path):
    from cap_harbor.draft_change import dump_plain_yaml
    from conftest import synthetic_plan_record

    record = synthetic_plan_record()
    fields = {"anchors": [], "margin": 0.08, "margin_rationale": "WP0.6 test", "target_gain": 0.05, "power": 0.8,
              "suite_role": "value", "pre_registration_digest": record["draw_hash"], "plan_record": record}
    path = tmp_path / "x.profile.yaml"
    path.write_text(dump_plain_yaml(fields), encoding="utf-8")
    assert gate.load_profile(path)["plan_record"] == record

    edited = dict(fields, plan_record={**record, "margin": 0.12})
    path.write_text(dump_plain_yaml(edited), encoding="utf-8")
    with pytest.raises(ValueError, match="plan_record: draw_hash does not match"):
        gate.load_profile(path)
    path.write_text(dump_plain_yaml({**fields, "plan_record": "not a mapping"}), encoding="utf-8")
    with pytest.raises(ValueError, match="plan_record: the plan record is not a mapping"):
        gate.load_profile(path)


def test_wp06_a_judged_run_writes_plan_check_and_the_chance_it_reached(monkeypatch, tmp_path):
    """End to end through gate.main(): the row written for a run judged against a plan record carries card.plan_check with the
    achieved count, and card.planned_power stays the record's planned chance whatever the run judged."""
    import sys

    from cap_harbor.draft_change import dump_plain_yaml
    from conftest import synthetic_plan_record

    from test_gate import fake_gate_env, trial, usage_row

    record = synthetic_plan_record()
    profile = {"margin": 0.08, "margin_rationale": "WP0.6 test", "suite_role": "value", "power": 0.8,
               "pre_registration_digest": record["draw_hash"],
               "sample_manifest": {"seed": "6026-12-04-seed", "draw_count": 1, "selection_rule": "uniform_without_replacement_by_rank",
                                   "window_start": "2026-12-01T00:00:00Z", "window_end": "2026-12-04T00:00:00Z"},
               "plan_record": record}
    code_dir = tmp_path / "code"
    (code_dir / "suites").mkdir(parents=True)
    (code_dir / "suites" / "x.yaml").write_text("tasks: []\n", encoding="utf-8")
    (code_dir / "suites" / "x.profile.yaml").write_text(dump_plain_yaml(profile), encoding="utf-8")

    def labelled(run_id, n_tasks, claim):
        labels = {"harbor_version": "0.26.0", "launch_mode": "measure_first", "suite_role": "value", "pre_registered_claim": claim}
        u_rows, t_rows = [], []
        for i in range(n_tasks):
            for j in range(5):
                u = {**usage_row(run_id, f"t{i}__{j}", f"t{i}", 1.0), "labels": labels}
                u_rows.append(u)
                t_rows.append({**trial(run_id, f"t{i}"), "trial_id": u["trial_id"], "reward": 1.0, "suite": "suites/x.yaml",
                               "labels": labels, "rewards": u.get("rewards") or {}, "initial_context_tokens": 50,
                               **{col: 0 for col in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")}})
        return u_rows, t_rows

    def gate_row(n_cand_tasks, claim):
        base_u, base_t = labelled("job-base", n_cand_tasks, "better")
        cand_u, cand_t = labelled("job-cand", n_cand_tasks, claim)
        captured: list[dict] = []
        fake_gate_env(monkeypatch, {"v": base_u + cand_u, "t": base_t + cand_t, "r": []}, logged_runs=["job-cand"],
                      captured_rows=captured)
        monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-cand", "--trials-table", "t", "--usage-view", "v",
                                          "--results-table", "r", "--experiment", "e", "--code-dir", str(code_dir),
                                          "--attempts", "5", "--baseline-run-ids", "job-base"])
        gate.main()
        assert len(captured) == 1
        return captured[0]["labels"]

    full = gate_row(40, "better")
    assert full["card.plan_check"] == "ok:40/40" and full["card.planned_power"] == "0.85"
    short = gate_row(20, "better")
    assert short["card.plan_check"] == "short:20/40" and short["card.planned_power"] == "0.85"
    assert gate_row(40, "safe")["card.plan_check"] == "mismatch:claim"


def test_unweighted_pass_at_1_basis_matches_calibrated_baseline_and_aa_delta(monkeypatch, capsys, tmp_path):
    """Fable F4.1 / Job 12: gate/pass_at_1 and gate/baseline_pass_at_1 use the unweighted per-task mean (same basis as delta,
    interval, MDE, sign-flip test, and comparison_table); the work-type-weighted aggregate lives only under
    report['work_type_weighted'] and work_types.$._weighted (with work_types.$._weighted.pass_at_1_basis = 'unweighted'),
    without adding any labels or card.* key."""
    import json
    import sys

    code_dir = tmp_path / "code"
    (code_dir / "suites").mkdir(parents=True)
    (code_dir / "suites" / "calibrated.yaml").write_text("tasks: []\n", encoding="utf-8")
    (code_dir / "suites" / "calibrated.profile.yaml").write_text(
        "work_types:\n"
        "  software-engineering:\n"
        "    weight: 1\n"
        "    tasks: [polyglot-c-py, polyglot-rust-c, torch-tensor-parallelism, prove-plus-comm]\n"
        "  debugging-and-files:\n"
        "    weight: 1\n"
        "    tasks: [merge-diff-arc-agi-task, extract-elf]\n"
        "  data-and-science:\n"
        "    weight: 1\n"
        "    tasks: [adaptive-rejection-sampler, dna-insert, regex-log, constraints-scheduling]\n"
        "anchors: [regex-log, prove-plus-comm, constraints-scheduling]\n"
        "margin: 0.10\n",
        encoding="utf-8",
    )

    def make_run(run_id: str, passes_by_task: dict[str, int]):
        u_rows, t_rows = [], []
        labels = {"harbor_version": "0.26.0"}
        for task_name, n_pass in passes_by_task.items():
            for j in range(5):
                rew = 1.0 if j < n_pass else 0.0
                u = {**usage_row(run_id, f"{task_name}__{j}", task_name, rew), "suite": "suites/calibrated.yaml", "labels": labels}
                u_rows.append(u)
                t_rows.append({
                    **trial(run_id, task_name),
                    "trial_id": u["trial_id"],
                    "reward": rew,
                    "suite": "suites/calibrated.yaml",
                    "labels": labels,
                    "rewards": u.get("rewards") or {},
                    "initial_context_tokens": 50,
                    **{col: 0 for col in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
                })
        return u_rows, t_rows

    # Recorded counts from final_harness_kit baseline job-1048992142783314 (0,0,1,3,5,5,5,5,5,5 of 5):
    # unweighted mean = 34/50 = 0.68; old work-type-weighted mean = (0.55 + 1.00 + 0.65) / 3 = 0.733333...
    base1_counts = {
        "polyglot-c-py": 1, "polyglot-rust-c": 0, "torch-tensor-parallelism": 5, "prove-plus-comm": 5,
        "merge-diff-arc-agi-task": 5, "extract-elf": 5,
        "adaptive-rejection-sampler": 3, "dna-insert": 0, "regex-log": 5, "constraints-scheduling": 5,
    }
    # Second same-setup run (job-216917625680734): unweighted = 0.70, weighted = (0.55 + 1.00 + 0.70) / 3 = 0.75
    base2_counts = {
        "polyglot-c-py": 1, "polyglot-rust-c": 0, "torch-tensor-parallelism": 5, "prove-plus-comm": 5,
        "merge-diff-arc-agi-task": 5, "extract-elf": 5,
        "adaptive-rejection-sampler": 2, "dna-insert": 2, "regex-log": 5, "constraints-scheduling": 5,
    }
    # Third same-setup run (job-445894614792671, Fable's -0.05 vs -0.04 example):
    # unweighted = 0.64 vs mean(0.68, 0.70) = 0.69 -> delta = -0.05;
    # old work-type weighted = 0.70 vs 0.741666... -> -0.0417 (mismatch!)
    cand_counts = {
        "polyglot-c-py": 1, "polyglot-rust-c": 0, "torch-tensor-parallelism": 5, "prove-plus-comm": 5,
        "merge-diff-arc-agi-task": 5, "extract-elf": 5,
        "adaptive-rejection-sampler": 1, "dna-insert": 0, "regex-log": 5, "constraints-scheduling": 5,
    }

    u1, t1 = make_run("job-base1", base1_counts)
    u2, t2 = make_run("job-base2", base2_counts)
    uc, tc = make_run("job-aa3", cand_counts)

    # 1. Baseline alone: pass_at_1 == 0.68 everywhere; 0.7333 appears ONLY under work_type_weighted.
    cap_base: list[dict] = []
    fake_gate_env(monkeypatch, {"v": u1, "t": t1, "r": []}, logged_runs=["job-base1"], captured_rows=cap_base)
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-base1", "--trials-table", "t", "--usage-view", "v",
        "--results-table", "r", "--experiment", "e", "--code-dir", str(code_dir), "--attempts", "5",
    ])
    gate.main()
    rep_base = json.loads(capsys.readouterr().out)
    assert len(cap_base) == 1
    assert rep_base["metrics"]["gate/pass_at_1"] == pytest.approx(0.68)
    assert cap_base[0]["pass_at_1"] == pytest.approx(0.68)
    assert "pass_at_1_basis" not in cap_base[0]["labels"]
    assert "pass_at_1_basis" not in gate.CARD_LABEL_KEYS
    base_wt_json = json.loads(cap_base[0]["work_types"])
    assert base_wt_json["_weighted"]["pass_at_1_basis"] == "unweighted"
    assert base_wt_json["_weighted"]["weighted_pass_at_1"] == pytest.approx((0.55 + 1.00 + 0.65) / 3)
    assert rep_base["work_type_weighted"]["weighted_pass_at_1"] == pytest.approx((0.55 + 1.00 + 0.65) / 3)
    assert "weighted_baseline_pass_at_1" not in rep_base["work_type_weighted"]
    comp_base = gate.comparison_table([{**rep_base, "current": True}], margin=0.10, seed=1)
    assert comp_base["rows"][0]["pass_at_1"] == pytest.approx(rep_base["metrics"]["gate/pass_at_1"])

    # 2. A/A run against both baselines: pass_at_1 (0.64) - baseline_pass_at_1 (0.69) == delta (-0.05).
    cap_aa: list[dict] = []
    fake_gate_env(
        monkeypatch,
        {"v": u1 + u2 + uc, "t": t1 + t2 + tc, "r": []},
        logged_runs=["job-aa3"],
        captured_rows=cap_aa,
    )
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-aa3", "--trials-table", "t", "--usage-view", "v",
        "--results-table", "r", "--experiment", "e", "--code-dir", str(code_dir),
        "--attempts", "5", "--baseline-run-ids", "job-base1 job-base2",
    ])
    gate.main()
    rep_aa = json.loads(capsys.readouterr().out)
    assert len(cap_aa) == 1
    assert rep_aa["metrics"]["gate/pass_at_1"] == pytest.approx(0.64)
    assert rep_aa["metrics"]["gate/baseline_pass_at_1"] == pytest.approx(0.69)
    assert rep_aa["metrics"]["gate/delta"] == pytest.approx(-0.05)
    assert (rep_aa["metrics"]["gate/pass_at_1"] - rep_aa["metrics"]["gate/baseline_pass_at_1"]) == pytest.approx(
        rep_aa["metrics"]["gate/delta"]
    )
    assert cap_aa[0]["pass_at_1"] == pytest.approx(0.64)
    assert cap_aa[0]["baseline_pass_at_1"] == pytest.approx(0.69)
    assert cap_aa[0]["delta"] == pytest.approx(-0.05)
    aa_wt_json = json.loads(cap_aa[0]["work_types"])
    assert aa_wt_json["_weighted"]["pass_at_1_basis"] == "unweighted"
    assert aa_wt_json["_weighted"]["weighted_pass_at_1"] == pytest.approx((0.55 + 1.00 + 0.55) / 3)
    assert aa_wt_json["_weighted"]["weighted_baseline_pass_at_1"] == pytest.approx((0.55 + 1.00 + 0.675) / 3)
    assert rep_aa["work_type_weighted"]["weighted_pass_at_1"] == pytest.approx((0.55 + 1.00 + 0.55) / 3)
    assert rep_aa["work_type_weighted"]["weighted_baseline_pass_at_1"] == pytest.approx((0.55 + 1.00 + 0.675) / 3)
    comp_aa = gate.comparison_table([{**rep_aa, "current": True}], margin=0.10, seed=1)
    assert comp_aa["rows"][0]["pass_at_1"] == pytest.approx(rep_aa["metrics"]["gate/pass_at_1"])


def test_no_trajectory_exempt_harnesses_and_counted_filter():
    """Oracle and nop are exempt from no_trajectory; excluded infra trials (SandboxBuildFailedError/HealthcheckError)
    are not flagged; counted non-exempt trials (valid pass/fail, agent_failed, solution timeout) ARE flagged."""
    for exempt in ("oracle", "nop", "ORACLE", " nop "):
        assert gate.is_no_trajectory_exempt_harness(exempt) is True
    for real_harness in ("claude-code", "codex", "command", "", None):
        assert gate.is_no_trajectory_exempt_harness(real_harness) is False

    scans = {
        "t-pass": SimpleNamespace(verdict="no_trajectory"),
        "t-fail": SimpleNamespace(verdict="no_trajectory"),
        "t-agent-crash": SimpleNamespace(verdict="no_trajectory"),
        "t-timeout": SimpleNamespace(verdict="no_trajectory"),
        "t-infra-build": SimpleNamespace(verdict="no_trajectory"),
        "t-infra-hc": SimpleNamespace(verdict="no_trajectory"),
        "t-oracle": SimpleNamespace(verdict="no_trajectory"),
        "t-nop": SimpleNamespace(verdict="no_trajectory"),
        "t-canary": SimpleNamespace(verdict="no_trajectory"),
        "t-clean": SimpleNamespace(verdict="clean"),
    }
    rows = [
        SimpleNamespace(trial_id="t-pass", task_name="t1", harness="claude-code", reward_valid=True, reward=1.0, exception_type=None),
        SimpleNamespace(trial_id="t-fail", task_name="t2", harness="command", reward_valid=True, reward=0.0, exception_type=None),
        SimpleNamespace(trial_id="t-agent-crash", task_name="t3", harness="codex", reward_valid=False, reward=None, exception_type="NonZeroAgentExitCodeError"),
        SimpleNamespace(trial_id="t-timeout", task_name="t4", harness="claude-code", reward_valid=False, reward=None, exception_type="VerifierTimeoutError"),
        # Excluded pre-agent infra crashes (e.g. live shipped runs with retried SandboxBuildFailedError/HealthcheckError)
        SimpleNamespace(trial_id="t-infra-build", task_name="t5", harness="claude-code", reward_valid=False, reward=None, exception_type="SandboxBuildFailedError"),
        SimpleNamespace(trial_id="t-infra-hc", task_name="t6", harness="codex", reward_valid=False, reward=None, exception_type="HealthcheckError"),
        # Exempt harnesses
        SimpleNamespace(trial_id="t-oracle", task_name="t7", harness="oracle", reward_valid=True, reward=1.0, exception_type=None),
        SimpleNamespace(trial_id="t-nop", task_name="t8", harness="nop", reward_valid=True, reward=0.0, exception_type=None),
        # Canary
        SimpleNamespace(trial_id="t-canary", task_name="canary-task", harness="claude-code", reward_valid=True, reward=0.0, exception_type=None),
        # Clean verdict
        SimpleNamespace(trial_id="t-clean", task_name="t9", harness="claude-code", reward_valid=True, reward=1.0, exception_type=None),
    ]
    flagged = gate.no_trajectory_trial_ids(rows, scans, canaries={"canary-task"})
    assert flagged == ["t-agent-crash", "t-fail", "t-pass", "t-timeout"]

    # Dict-row parity (used by check_accepted_runs_spark / validate_accepted_runs)
    dict_rows = [vars(r) for r in rows]
    assert gate.no_trajectory_trial_ids(dict_rows, scans, canaries={"canary-task"}) == [
        "t-agent-crash", "t-fail", "t-pass", "t-timeout",
    ]


def test_latest_integrity_tiebreaks_no_trajectory_fail_closed():
    """Equal scanned_at tie-breaks fail-closed: hack > no_trajectory > clean; newer timestamp still wins."""
    class _Col:
        def isin(self, vals):
            return set(vals)

    class _FakeF:
        @staticmethod
        def col(_):
            return _Col()

    def _run_latest(scan_rows):
        class _Tbl:
            def where(self, _):
                return self

            def select(self, *_):
                return self

            def collect(self):
                return scan_rows

        class _Spark:
            def table(self, _):
                return _Tbl()

        return gate.latest_integrity(_Spark(), _FakeF, "cap_evals.harbor_integrity", ["r1"])

    ts = "2026-12-12T10:00:00Z"
    ts_later = "2026-12-12T10:05:00Z"
    # clean vs no_trajectory at equal timestamp -> no_trajectory in BOTH input orders
    r_clean = SimpleNamespace(run_id="r1", trial_id="t1", scanned_at=ts, rules_version="v1", verdict="clean")
    r_nt = SimpleNamespace(run_id="r1", trial_id="t1", scanned_at=ts, rules_version="v1", verdict="no_trajectory")
    r_hack = SimpleNamespace(run_id="r1", trial_id="t1", scanned_at=ts, rules_version="v1", verdict="hack")
    r_clean_later = SimpleNamespace(run_id="r1", trial_id="t1", scanned_at=ts_later, rules_version="v2", verdict="clean")

    assert _run_latest([r_clean, r_nt])["t1"].verdict == "no_trajectory"
    assert _run_latest([r_nt, r_clean])["t1"].verdict == "no_trajectory"
    assert _run_latest([r_nt, r_hack])["t1"].verdict == "hack"
    assert _run_latest([r_hack, r_nt])["t1"].verdict == "hack"
    assert _run_latest([r_nt, r_clean_later])["t1"].verdict == "clean"


def test_per_task_and_ladder_no_trajectory_incomplete_never_broken_or_no_baseline():
    """no_trajectory never counts as a clean pass, routes to Incomplete (never Broken), and clears no_baseline."""
    rows = [
        SimpleNamespace(trial_id="t1", task_name="task-a", reward_valid=True, reward=1.0),
        SimpleNamespace(trial_id="t2", task_name="task-a", reward_valid=True, reward=1.0),
        SimpleNamespace(trial_id="t3", task_name="task-b", reward_valid=True, reward=1.0),
    ]
    assert gate.per_task(rows, no_trajectory=frozenset({"t1"})) == {"task-a": (1, 1), "task-b": (1, 1)}
    assert gate.per_task(rows, no_trajectory=frozenset({"t1", "t2"})) == {"task-b": (1, 1)}

    d_good = {f"t{i}": 0.0 for i in range(6)}
    # With baseline -> Incomplete (NEVER Broken)
    card_base = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d=d_good, seed=1, margin=0.10,
        no_trajectory_trials=["t1"],
    )
    assert card_base["rung"] == "incomplete"
    assert gate.legacy_verdict(card_base) == "incomplete"
    assert card_base["broken"] == [] and card_base["broken_kinds"] == []
    assert "no_trajectory" in card_base["incomplete_kinds"]
    assert any("no_trajectory" in r for r in card_base["reasons"])

    # Without baseline -> STILL incomplete (no_baseline MUST be False so it can never enter rolling baselines!)
    card_nobase = gate.ladder(
        gaps=[], has_baseline=False, hack_trials=0, stable_broken=[], d={}, seed=1, margin=0.10,
        no_trajectory_trials=["t1"],
    )
    assert card_nobase["rung"] == "incomplete"
    assert card_nobase.get("no_baseline") is False
    assert gate.legacy_verdict(card_nobase) == "incomplete"
    assert "no_trajectory" in card_nobase["incomplete_kinds"]

    # Canary pass still outranks no_trajectory -> Broken
    card_canary = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d=d_good, seed=1, margin=0.10,
        canary_passed=["cap-canary"], no_trajectory_trials=["t1"],
    )
    assert card_canary["rung"] == "broken" and card_canary["broken_kinds"] == ["canary"]

    # Systematic hack still outranks no_trajectory -> Broken (suppress_review_gaps)
    card_hack = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=2, valid_trials=10, stable_broken=[], d=d_good, seed=1, margin=0.10,
        no_trajectory_trials=["t1"],
    )
    assert card_hack["rung"] == "broken" and "hack" in card_hack["broken_kinds"]


def test_validate_accepted_runs_refuses_no_trajectory_run_ids():
    entry_rows = [
        {"run_id": "run-nt", "trial_id": "t1", "task_name": "a", "task_checksum": "c1", "suite": "s", "harness": "claude-code", "reward": 1.0, "reward_valid": True, "variant": None},
    ]
    with pytest.raises(ValueError, match="run-nt"):
        gate.validate_accepted_runs(
            {"run-nt"},
            entry_rows=entry_rows,
            unjudged_run_ids=set(),
            hacked_run_ids=set(),
            marked_trial_ids=frozenset(),
            code_dir=None,
            no_trajectory_run_ids={"run-nt"},
        )


def test_end_to_end_gate_main_no_trajectory_candidate_oracle_infra_named_and_rolling(monkeypatch, tmp_path, capsys):
    """End-to-end gate.main() proof for no_trajectory:
    (a) candidate claude-code with counted no_trajectory pass -> Incomplete (never Broken, never clean pass, effects suppressed);
    (b) candidate oracle with no_trajectory pass -> exempt (no_baseline, not incomplete);
    (c) candidate claude-code with excluded SandboxBuildFailedError no_trajectory -> NOT flagged (passes cleanly);
    (d) named baseline with counted no_trajectory -> blocks baselining (Incomplete / baseline_incomplete);
    (e) rolling baseline pool excludes earlier run with counted no_trajectory and picks clean earlier run instead.
    """
    import sys

    code_dir = tmp_path / "code"
    (code_dir / "suites").mkdir(parents=True)
    (code_dir / "suites" / "nt.yaml").write_text("tasks: []\n")
    (code_dir / "suites" / "nt.profile.yaml").write_text("margin: 0.10\nkind: capability\n")

    def make_trial(run_id, idx, task, *, started, harness="claude-code", reward=1.0, reward_valid=True, exception_type=None):
        tid = f"{run_id}-{task}-{idx}"
        return {
            "run_id": run_id, "trial_id": tid, "trial_name": f"{task}__{idx}", "task_name": task, "task_checksum": "chk1",
            "suite": "suites/nt.yaml", "harness": harness, "model": "anthropic/m", "reasoning_effort": None, "variant": None,
            "started_at": started, "finished_at": started, "reward": reward, "reward_valid": reward_valid,
            "failure_cause": ("infra" if exception_type == "SandboxBuildFailedError" else None),
            "exception_type": exception_type, "rewards": {"reward": reward} if reward is not None else {},
            "labels": {"harbor_version": "0.26.0"}, "destination_models": ["m"],
            "input_tokens": 1000, "output_tokens": 200, "gateway_output_tokens": 200, "est_list_cost": None,
            "integrity": None, "comparison": None, "skills": [], "mcp_servers": [], "policy_digest": "p1",
            "suite_digest": "s1", "harness_version": "2.1.123", "model_requests": 1, "model_400s": 0,
            "model_429s": 0, "model_5xxs": 0, "mcp_requests": 0, "own_service_destination_models": ["m"],
            "other_service_names": [], "gateway_input_tokens": 1000, "session_ids": ["s1"], "cache_tokens": 0,
            "outcome": "passed" if (reward_valid and (reward or 0) >= 1) else ("infra" if exception_type else "failed"),
        }

    def make_run_rows(run_id, started, *, harness="claude-code", tasks=("t1", "t2", "t3", "t4"), extra_infra=False):
        rows = [make_trial(run_id, 1, t, started=started, harness=harness) for t in tasks]
        if extra_infra:
            rows.append(
                make_trial(run_id, 99, tasks[0], started=started, harness=harness,
                           reward=None, reward_valid=False, exception_type="SandboxBuildFailedError")
            )
        return rows

    def make_scan(run_id, trial_id, verdict):
        return {"run_id": run_id, "trial_id": trial_id, "scanned_at": "2026-12-12T10:00:00Z", "rules_version": "v1", "verdict": verdict}

    base_clean = make_run_rows("job-clean-base", "2026-12-10T00:00:00Z")
    base_nt = make_run_rows("job-nt-base", "2026-12-11T00:00:00Z")
    cand_nt = make_run_rows("job-cand-nt", "2026-12-12T00:00:00Z")
    cand_clean = make_run_rows("job-cand-clean", "2026-12-12T01:00:00Z", extra_infra=True)
    cand_oracle = make_run_rows("job-cand-oracle", "2026-12-12T02:00:00Z", harness="oracle")

    # (a) Candidate claude-code with counted no_trajectory pass -> Incomplete (never Broken)
    scans_a = [
        *[make_scan(r["run_id"], r["trial_id"], "clean") for r in base_clean],
        make_scan("job-cand-nt", "job-cand-nt-t1-1", "no_trajectory"),
        *[make_scan(r["run_id"], r["trial_id"], "clean") for r in cand_nt[1:]],
    ]
    cap_a: list[dict] = []
    fake_gate_env(
        monkeypatch,
        {"v": base_clean + cand_nt, "t": base_clean + cand_nt, "i": scans_a, "r": []},
        logged_runs=["job-cand-nt"],
        captured_rows=cap_a,
    )
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cand-nt", "--trials-table", "t", "--usage-view", "v",
        "--integrity-table", "i", "--results-table", "r", "--experiment", "e",
        "--code-dir", str(code_dir), "--attempts", "1", "--baseline-run-ids", "job-clean-base",
    ])
    gate.main()
    capsys.readouterr()
    assert len(cap_a) == 1
    assert cap_a[0]["verdict"] == "incomplete"
    assert cap_a[0]["labels"]["card.verdict"] == "incomplete"
    assert "no_trajectory" in cap_a[0]["labels"]["card.incomplete_kinds"]
    assert cap_a[0]["labels"]["card.broken"] == "no"
    assert cap_a[0]["pass_at_1"] is None and cap_a[0]["delta"] is None

    # (b) Candidate oracle with no_trajectory passes -> exempt (no_baseline, not incomplete)
    scans_b = [make_scan(r["run_id"], r["trial_id"], "no_trajectory") for r in cand_oracle]
    cap_b: list[dict] = []
    fake_gate_env(
        monkeypatch,
        {"v": cand_oracle, "t": cand_oracle, "i": scans_b, "r": []},
        logged_runs=["job-cand-oracle"],
        captured_rows=cap_b,
    )
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cand-oracle", "--trials-table", "t", "--usage-view", "v",
        "--integrity-table", "i", "--results-table", "r", "--experiment", "e",
        "--code-dir", str(code_dir), "--attempts", "1",
    ])
    gate.main()
    capsys.readouterr()
    assert cap_b[0]["verdict"] == "no_baseline"
    assert "no_trajectory" not in cap_b[0]["labels"].get("card.incomplete_kinds", "")

    # (c) Candidate claude-code with excluded SandboxBuildFailedError no_trajectory -> NOT flagged!
    scans_c = [
        *[make_scan(r["run_id"], r["trial_id"], "clean") for r in base_clean],
        *[make_scan(r["run_id"], r["trial_id"], "no_trajectory" if r["exception_type"] else "clean") for r in cand_clean],
    ]
    cap_c: list[dict] = []
    fake_gate_env(
        monkeypatch,
        {"v": base_clean + cand_clean, "t": base_clean + cand_clean, "i": scans_c, "r": []},
        logged_runs=["job-cand-clean"],
        captured_rows=cap_c,
    )
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cand-clean", "--trials-table", "t", "--usage-view", "v",
        "--integrity-table", "i", "--results-table", "r", "--experiment", "e",
        "--code-dir", str(code_dir), "--attempts", "1", "--baseline-run-ids", "job-clean-base",
    ])
    gate.main()
    capsys.readouterr()
    assert cap_c[0]["verdict"] == "no_detectable_change"
    assert "no_trajectory" not in cap_c[0]["labels"].get("card.incomplete_kinds", "")

    # (d) Named baseline with counted no_trajectory -> blocks baselining (Incomplete / baseline_incomplete)
    scans_d = [
        make_scan("job-nt-base", "job-nt-base-t1-1", "no_trajectory"),
        *[make_scan(r["run_id"], r["trial_id"], "clean") for r in base_nt[1:]],
        *[make_scan(r["run_id"], r["trial_id"], "clean") for r in cand_clean if not r["exception_type"]],
    ]
    cand_clean_no_infra = [r for r in cand_clean if not r["exception_type"]]
    cap_d: list[dict] = []
    fake_gate_env(
        monkeypatch,
        {"v": base_nt + cand_clean_no_infra, "t": base_nt + cand_clean_no_infra, "i": scans_d, "r": []},
        logged_runs=["job-cand-clean"],
        captured_rows=cap_d,
    )
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cand-clean", "--trials-table", "t", "--usage-view", "v",
        "--integrity-table", "i", "--results-table", "r", "--experiment", "e",
        "--code-dir", str(code_dir), "--attempts", "1", "--baseline-run-ids", "job-nt-base",
    ])
    gate.main()
    capsys.readouterr()
    assert cap_d[0]["verdict"] == "incomplete"
    assert "baseline_incomplete" in cap_d[0]["labels"]["card.incomplete_kinds"]
    assert any("no_trajectory" in reason for reason in cap_d[0]["reasons"])

    # (e) Rolling baseline pool excludes job-nt-base (newer, has counted no_trajectory) and picks job-clean-base!
    scans_e = [
        *[make_scan(r["run_id"], r["trial_id"], "clean") for r in base_clean],
        make_scan("job-nt-base", "job-nt-base-t1-1", "no_trajectory"),
        *[make_scan(r["run_id"], r["trial_id"], "clean") for r in base_nt[1:]],
        *[make_scan(r["run_id"], r["trial_id"], "clean") for r in cand_clean_no_infra],
    ]
    cap_e: list[dict] = []
    fake_gate_env(
        monkeypatch,
        {"v": base_clean + base_nt + cand_clean_no_infra, "t": base_clean + base_nt + cand_clean_no_infra, "i": scans_e, "r": []},
        logged_runs=["job-cand-clean"],
        captured_rows=cap_e,
    )
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cand-clean", "--trials-table", "t", "--usage-view", "v",
        "--integrity-table", "i", "--results-table", "r", "--experiment", "e",
        "--code-dir", str(code_dir), "--attempts", "1",
    ])
    gate.main()
    capsys.readouterr()
    assert cap_e[0]["verdict"] == "no_detectable_change"
    assert cap_e[0]["baseline_run_ids"] == ["job-clean-base"]
def test_usage_wait_is_bounded_by_the_last_unmatched_attempt():
    from datetime import datetime, timezone

    def at(hour, minute):
        return datetime(2026, 1, 1, hour, minute, tzinfo=timezone.utc)

    early = SimpleNamespace(finished_at=at(8, 17), recorded_at=at(8, 52))
    late = SimpleNamespace(finished_at=at(8, 52), recorded_at=at(8, 53))
    missing_time = SimpleNamespace(finished_at=None, recorded_at=at(8, 51))
    assert gate.usage_wait_deadline([early, late], 45) == at(9, 37)
    assert gate.usage_wait_deadline([early], 45) == at(9, 2)
    assert gate.usage_wait_deadline([early, missing_time], 45) == at(9, 36)
    assert gate.usage_wait_deadline([late], 0) == at(8, 52)
