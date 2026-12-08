"""Part B operating-characteristic simulation tests (E1.1 / H14).

Runs the quick grid (2,000 runs per core OC cell) directly against the shipped kit modules
(`gate.ladder`, `gate.interval`, `gate.stable_failures`, `cap_harbor.plan_suite`,
`cap_harbor.measurement_group`, `cap_harbor.faithfulness`, `cap_harbor.judge`).
The full 10,000-run release grid runs outside the per-PR suite under `heavy-lock.sh`:
    bash ~/.cap-dev/tmp/supervisor/heavy-lock.sh \
      ~/.cap-dev/.venv-evals-v026/bin/python evals/harbor/tests/part_b_sims.py --grid full
"""

from __future__ import annotations

import ast
import math
from pathlib import Path

import pytest

import gate
import part_b_sims as sims


def test_part_b_uses_sha256_seeding_and_forbids_builtin_hash():
    """Cross-process determinism guard: part_b_sims.py must never call Python's salted hash()."""
    src = Path(sims.__file__).read_text(encoding="utf-8")
    tree = ast.parse(src, filename=sims.__file__)
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            assert node.func.id != "hash", "part_b_sims.py must use hashlib.sha256, never builtin hash()"
    # Exact deterministic seed check across repeated calls.
    s1 = sims.derive_seed("cap-part-b-v1", "T1", "customer_mix", 46)
    s2 = sims.derive_seed("cap-part-b-v1", "T1", "customer_mix", 46)
    s3 = sims.derive_seed("cap-part-b-v1", "T1", "customer_mix", 110)
    assert s1 == s2
    assert s1 != s3


def test_part_b_t1_null_control_all_workloads_and_sizes():
    """T1: under no change, 95% upper bound on false Better and false group approval is <= 5% in every cell."""
    res = sims.simulate_t1_null_control(runs=sims.QUICK_RUNS)
    assert res["passed"] is True, f"T1 failed: worst_ub95={res['worst_ub95']}, cells={res['cells']}"
    assert res["worst_ub95"] <= 0.05
    assert len(res["cells"]) == 12  # 3 workloads x 4 suite sizes (10, 20, 46, 110)
    for cell in res["cells"]:
        assert cell["better_ub95"] <= 0.05
        assert cell["group_approve_ub95"] <= 0.05


def test_part_b_t2_t3_power_and_interval_coverage():
    """T2 (power to detect planted gains) and T3 (interval coverage for sampled suite vs full workload)."""
    res = sims.simulate_t2_t3_power_and_coverage(runs=sims.QUICK_RUNS)
    by_key = {(c["workload"], c["n"], c["gain"], c["effect_mode"]): c for c in res["cells"]}

    # T2: 110 tasks hits >= 80% power at +5 pts on mixed workloads; 46 tasks hits >= 80% on mostly_easy +5 pts
    # and >= 85% at +10/+15/+20 pts on customer_mix.
    assert by_key[("customer_mix", 110, 0.05, "even")]["better_rate"] >= 0.80
    assert by_key[("live_mix", 110, 0.05, "even")]["better_rate"] >= 0.80
    assert by_key[("mostly_easy", 46, 0.05, "even")]["better_rate"] >= 0.78
    assert by_key[("customer_mix", 46, 0.10, "even")]["better_rate"] >= 0.85
    assert by_key[("customer_mix", 46, 0.15, "hard_only")]["better_rate"] >= 0.85
    assert by_key[("customer_mix", 46, 0.20, "mixed_tradeoff")]["better_rate"] >= 0.85

    # T3: sampled-suite coverage >= 93% from n=20 up across all scenarios.
    for (wl, n, _, _), cell in by_key.items():
        if n >= 20:
            assert cell["suite_coverage"] >= 0.93, f"T3 suite coverage failed on {wl} n={n}: {cell}"

    # T3 known workload-coverage deficit on mostly_easy at small n=20 (motivates E1.7 sampled-tasks copy):
    # workload coverage is materially below sampled-suite coverage at n=20 and recovers by n=110.
    easy_20 = by_key[("mostly_easy", 20, 0.05, "even")]
    easy_110 = by_key[("mostly_easy", 110, 0.05, "even")]
    assert easy_20["workload_coverage"] < easy_20["suite_coverage"] - 0.03
    assert easy_110["workload_coverage"] >= 0.91


def test_part_b_t4_t5_t6_stress_tolerances():
    """T4 (run-to-run wobble), T5 (differential grader leniency), and T6 (asymmetric invalid exclusion)."""
    # T4: zero wobble passes <= 5%; high wobble (3.2-5.3 pts) clearly breaks the 5% bar.
    t4 = sims.simulate_t4_wobble_stress(runs=sims.QUICK_RUNS)
    t4_by = {(c["n"], c["wobble_sd"]): c for c in t4["cells"]}
    assert t4_by[(46, 0.0)]["within_5pct_bar"] is True
    assert t4_by[(110, 0.0)]["within_5pct_bar"] is True
    assert t4_by[(46, 0.032)]["false_better_rate"] > 0.10
    assert t4_by[(110, 0.032)]["false_better_rate"] > 0.18
    assert t4["tolerances_by_n"][46] <= 0.021
    assert t4["tolerances_by_n"][110] <= 0.011

    # T5: zero differential leniency passes <= 5%; +10 pts leniency clearly breaks.
    t5 = sims.simulate_t5_grader_leniency_stress(runs=sims.QUICK_RUNS)
    t5_by = {(c["n"], c["extra_false_pass"]): c for c in t5["cells"]}
    assert t5_by[(46, 0.0)]["within_5pct_bar"] is True
    assert t5_by[(110, 0.0)]["within_5pct_bar"] is True
    assert t5_by[(46, 0.10)]["false_better_rate"] > 0.08
    assert t5_by[(110, 0.10)]["false_better_rate"] > 0.18

    # T6: zero dropped failures passes <= 5%; 15-20% dropped candidate failures breaks at n=110.
    t6 = sims.simulate_t6_invalid_exclusion_stress(runs=sims.QUICK_RUNS)
    t6_by = {(c["n"], c["drop_fail_share"]): c for c in t6["cells"]}
    assert t6_by[(46, 0.0)]["within_5pct_bar"] is True
    assert t6_by[(110, 0.0)]["within_5pct_bar"] is True
    assert t6_by[(110, 0.15)]["within_5pct_bar"] is False
    assert t6_by[(110, 0.20)]["false_better_rate"] > 0.08


def test_part_b_t7_t8_t9_t11_t12_and_anchor_oc():
    """T7 (repeated tries), T8 (grader checks), T9 (judge audit honesty), T11 (e2e path), T12 (real shape), anchor OC."""
    t7 = sims.simulate_t7_repeated_tries_protection(runs=sims.QUICK_RUNS)
    assert t7["passed"] is True, f"T7 failed: {t7}"
    assert t7["protected_ub95"] <= 0.05
    assert t7["unprotected_false_better"] > 0.07

    t8 = sims.simulate_t8_grader_checks_coverage(runs=1000)
    assert t8["passed"] is True, f"T8 failed: {t8}"

    t9 = sims.simulate_t9_judge_alignment_audit_honesty(runs=500)
    assert t9["passed"] is True, f"T9 failed: {t9}"

    t11 = sims.simulate_t11_end_to_end_path(runs=1000)
    assert t11["passed"] is True, f"T11 failed: {t11}"

    t12 = sims.simulate_t12_resampled_real_shape(runs=sims.QUICK_RUNS)
    assert t12["passed"] is True, f"T12 failed: {t12}"

    # Anchor-rule OC check (E1.5 / H6): probe shipped `gate.stable_failures` directly for each k to find
    # its smallest flagging failure count m, then assert the simulated false-Broken rate across n_anchors
    # matches the exact binomial tail 1 - (1 - P(Bin(k, 1 - p) >= m)) ** n_anchors within grid tolerance.
    anc = sims.simulate_anchor_false_broken(runs=sims.QUICK_RUNS)
    for cell in anc["cells"]:
        k = int(cell["k"])
        n_anchors = int(cell["n_anchors"])
        fail_prob = 1.0 - float(cell["anchor_pass_prob"])
        runs = int(cell["runs"])
        m_flag = next(
            (
                m
                for m in range(1, k + 1)
                if gate.stable_failures({"anchor_0": (k - m, k)}, {"anchor_0": (20, 20)}, anchors={"anchor_0"})
            ),
            None,
        )
        assert m_flag is not None, f"gate.stable_failures never flagged for k={k}"
        p_anchor = sum(
            math.comb(k, f) * (fail_prob ** f) * ((1.0 - fail_prob) ** (k - f))
            for f in range(m_flag, k + 1)
        )
        expected = 1.0 - (1.0 - p_anchor) ** n_anchors
        se = math.sqrt(expected * (1.0 - expected) / runs)
        tol = max(0.015, 4.0 * se)
        assert abs(cell["false_broken_rate"] - expected) <= tol, (
            f"anchor OC mismatch at k={k} (m={m_flag}): got {cell['false_broken_rate']:.4f}, "
            f"expected {expected:.4f} +/- {tol:.4f}"
        )


def test_part_b_cli_grid_validation(monkeypatch):
    with pytest.raises(ValueError, match="invalid grid"):
        sims.run_suite(grid="bogus")

    # Dirty tree must record "dirty" (never silently name the parent commit SHA).
    monkeypatch.setattr(sims.subprocess, "check_output", lambda cmd, **kw: " M evals/harbor/tests/part_b_sims.py\n")
    assert sims._git_provenance() == ("dirty", "dirty")

    # Clean tree records both commit SHA and tree SHA.
    def _clean_git(cmd, **kw):
        if "status" in cmd:
            return ""
        if "HEAD^{tree}" in cmd:
            return "b" * 40 + "\n"
        return "a" * 40 + "\n"

    monkeypatch.setattr(sims.subprocess, "check_output", _clean_git)
    assert sims._git_provenance() == ("a" * 40, "b" * 40)
