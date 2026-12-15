"""Part B operating-characteristic simulation engine (E1.1).

Clean-room implementation built strictly from Fable's Part B specification text:
- Drives the shipped kit code directly (`gate.ladder`, `gate.interval`, `gate.stable_failures`,
  `cap_harbor.plan_suite.plan_decide`, `cap_harbor.measurement_group.combine_group_verdicts`,
  `cap_harbor.faithfulness.clopper_pearson` / `summarize`, and
  `cap_harbor.judge.partition_judge_labels` / `select_alignment_labels` / `select_audit_labels`).
- Uses `hashlib.sha256` exclusively for deterministic cross-process seeding (never Python `hash()`).
- Supports two grid sizes:
  - `quick` (2,000 runs per core OC cell): runs inside `tests/harbor/test_part_b_sims.py`
    on every PR gate.
  - `full` (10,000 runs per core OC cell): runs outside the per-PR suite under `heavy-lock.sh`
    for releases (`python3 tests/harbor/part_b_sims.py --grid full --out <path>`).
"""

from __future__ import annotations

import argparse
import hashlib
import inspect
import json
import math
import random
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

HARBOR_DIR = Path(__file__).resolve().parents[2] / "evals" / "harbor"
if str(HARBOR_DIR) not in sys.path:
    sys.path.insert(0, str(HARBOR_DIR))

import gate  # noqa: E402
from cap_harbor import faithfulness, judge, measurement_group, plan_suite  # noqa: E402

DEFAULT_MASTER_SEED = "cap-part-b-v1-2026-12-07"
ALPHA = 0.05
QUICK_RUNS = 2000
FULL_RUNS = 10000
_LADDER_HAS_SKIP_SIGNFLIP = "skip_signflip" in inspect.signature(gate.ladder).parameters


@dataclass(frozen=True)
class Workload:
    """Task-level baseline pass-rate mixture (easy / mid / hard strata)."""

    name: str
    strata: tuple[tuple[float, float], ...]  # (weight, base_pass_prob)

    def mean_pass_rate(self) -> float:
        return sum(w * p for w, p in self.strata)


WORKLOADS: dict[str, Workload] = {
    "mostly_easy": Workload("mostly_easy", ((0.93, 0.97), (0.04, 0.50), (0.03, 0.05))),
    "live_mix": Workload("live_mix", ((0.65, 0.96), (0.20, 0.50), (0.15, 0.08))),
    "customer_mix": Workload("customer_mix", ((0.70, 0.96), (0.10, 0.50), (0.20, 0.08))),
}

# Scrubbed realistic calibrated-like per-task pass probabilities (T12 resampling pool).
CALIBRATED_LIKE_POOL: tuple[float, ...] = (
    1.00, 1.00, 1.00, 0.96, 0.92, 0.88, 0.80, 0.68, 0.52, 0.36, 0.20, 0.08, 0.00,
)


def derive_seed(*parts: Any) -> int:
    """Derive a cross-process deterministic 64-bit integer seed via SHA-256 (never Python hash())."""
    joined = "|".join(str(p) for p in parts).encode("utf-8")
    return int.from_bytes(hashlib.sha256(joined).digest()[:8], "big")


def _clamp_prob(p: float) -> float:
    return min(max(p, 1e-6), 1.0 - 1e-6)


def _logit(p: float) -> float:
    q = _clamp_prob(p)
    return math.log(q / (1.0 - q))


def _sigmoid(z: float) -> float:
    if z >= 0:
        ez = math.exp(-z)
        return 1.0 / (1.0 + ez)
    ez = math.exp(z)
    return ez / (1.0 + ez)


def _solve_workload_logit_shift(workload: Workload, target_gain: float) -> float:
    """Solve for the constant logit shift giving expected pass-rate gain `target_gain` on `workload`."""
    if abs(target_gain) < 1e-12:
        return 0.0
    base_mean = workload.mean_pass_rate()
    target_mean = min(max(base_mean + target_gain, 0.001), 0.999)
    lo, hi = -12.0, 12.0
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        cur = sum(w * _sigmoid(_logit(p) + mid) for w, p in workload.strata)
        if cur < target_mean:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi)


def _binom(rng: random.Random, k: int, p: float) -> int:
    if p <= 0.0:
        return 0
    if p >= 1.0:
        return k
    return sum(1 for _ in range(k) if rng.random() < p)


def _sample_task_pair_probs(
    rng: random.Random,
    workload: Workload,
    n_tasks: int,
    *,
    target_gain: float = 0.0,
    effect_mode: str = "even",
) -> tuple[list[float], list[float], float]:
    """Sample `n_tasks` baseline/candidate probabilities (p_i, q_i) and return true workload gain."""
    weights = [w for w, _ in workload.strata]
    probs = [p for _, p in workload.strata]
    cum: list[float] = []
    acc = 0.0
    for w in weights:
        acc += w
        cum.append(acc)

    def _draw_base_p() -> float:
        u = rng.random()
        for idx, c in enumerate(cum):
            if u <= c:
                return probs[idx]
        return probs[-1]

    base_ps = [_draw_base_p() for _ in range(n_tasks)]
    if abs(target_gain) < 1e-12:
        return base_ps, list(base_ps), 0.0

    if effect_mode == "even":
        shift = _solve_workload_logit_shift(workload, target_gain)
        cand_ps = [_sigmoid(_logit(p) + shift) for p in base_ps]
        true_workload_gain = sum(w * (_sigmoid(_logit(p) + shift) - p) for w, p in workload.strata)
        return base_ps, cand_ps, true_workload_gain

    if effect_mode == "hard_only":
        # Concentrate gain onto the hardest stratum (capped at 0.98).
        hard_w, hard_p = workload.strata[-1]
        hard_lift = min(0.98 - hard_p, target_gain / max(hard_w, 1e-6))
        cand_ps = [min(0.98, p + hard_lift) if p <= hard_p + 1e-9 else p for p in base_ps]
        true_workload_gain = hard_w * hard_lift
        return base_ps, cand_ps, true_workload_gain

    if effect_mode == "mixed_tradeoff":
        # Gain on mid/hard tasks paired with a small -0.02 regression on easy tasks.
        easy_w, easy_p = workload.strata[0]
        easy_drop = 0.02
        rem_w = max(1.0 - easy_w, 1e-6)
        other_lift = (target_gain + easy_w * easy_drop) / rem_w
        cand_ps = [
            max(0.01, p - easy_drop) if p >= easy_p - 1e-9 else min(0.98, p + other_lift)
            for p in base_ps
        ]
        true_workload_gain = (
            -easy_w * easy_drop
            + sum(w * (min(0.98, p + other_lift) - p) for w, p in workload.strata[1:])
        )
        return base_ps, cand_ps, true_workload_gain

    raise ValueError(f"unsupported effect_mode {effect_mode!r}")


def _eval_better_and_interval(
    d: Mapping[str, float],
    *,
    seed: int,
    margin: float,
    audit_full_ladder: bool = False,
) -> tuple[bool, dict[str, Any]]:
    """Run shipped `gate.ladder` / `gate.interval` to evaluate Better and the 95% interval.

    CONTRACT: Callers may read ONLY `better`, the 95% interval (`card["stats"]`), and
    Better-claim group approval from the returned `card` — never `rung == "worse"`,
    `signflip_p`, or non-Better rungs. Mathematically, `gate.ladder` can only set
    `better=True` when `sum(d.values()) > 0` (`ci_low > 0` or AM-GM `theta_lo > 0`).
    On `sum(d) > 0`, calling `gate.ladder` with `compute_p_when_nonnegative=False` is
    exact for Better and takes ~35 us. On `sum(d) <= 0`, when `skip_signflip` is
    available on `gate.ladder` we pass `skip_signflip=True`; otherwise we call shipped
    `gate.interval` (and call full `gate.ladder` on `audit_full_ladder=True` draws to
    verify `better is False` directly).
    """
    vals = list(d.values())
    if sum(vals) > 0.0 or audit_full_ladder or _LADDER_HAS_SKIP_SIGNFLIP:
        kwargs: dict[str, Any] = {
            "gaps": [],
            "has_baseline": True,
            "hack_trials": 0,
            "stable_broken": [],
            "d": dict(d),
            "seed": seed,
            "margin": margin,
            "compute_p_when_nonnegative": False,
        }
        if _LADDER_HAS_SKIP_SIGNFLIP and not audit_full_ladder:
            kwargs["skip_signflip"] = True
        card = gate.ladder(**kwargs)
        return bool(card["better"]), card
    stats = gate.interval(vals)
    return False, {"rung": "inconclusive", "better": False, "stats": stats}


def upper_bound_95(hits: int, total: int) -> float:
    """Exact 95% upper confidence bound (two-sided 90% / one-sided 95% Clopper-Pearson upper) via shipped faithfulness."""
    ci = faithfulness.clopper_pearson(hits, total, alpha=0.10)
    assert ci is not None
    return float(ci[1])


def simulate_t1_null_control(
    *,
    runs: int = QUICK_RUNS,
    suite_sizes: Sequence[int] = (10, 20, 46, 110),
    workloads: Sequence[str] = ("mostly_easy", "live_mix", "customer_mix"),
    k: int = 5,
    margin: float = 0.05,
    master_seed: str = DEFAULT_MASTER_SEED,
) -> dict[str, Any]:
    """T1: identical setups through shipped `gate.ladder` AND `measurement_group.combine_group_verdicts`."""
    cells: list[dict[str, Any]] = []
    worst_ub = 0.0
    for w_name in workloads:
        wl = WORKLOADS[w_name]
        for n in suite_sizes:
            rng = random.Random(derive_seed(master_seed, "T1", w_name, n, k))
            better_hits = 0
            group_approve_hits = 0
            neg_audited = 0
            for i in range(runs):
                ps, _, _ = _sample_task_pair_probs(rng, wl, n, target_gain=0.0)
                d = {
                    f"t{j}": (_binom(rng, k, p) - _binom(rng, k, p)) / k
                    for j, p in enumerate(ps)
                }
                audit = sum(d.values()) <= 0.0 and neg_audited < 10
                if audit:
                    neg_audited += 1
                is_better, card = _eval_better_and_interval(
                    d,
                    seed=derive_seed(master_seed, "T1_ladder", w_name, n, i),
                    margin=margin,
                    audit_full_ladder=audit,
                )
                if audit:
                    assert is_better is False
                if is_better:
                    better_hits += 1
                # Pass through shipped measurement_group rule (value + passing guard).
                grp = measurement_group.combine_group_verdicts(
                    [
                        {"role": "value", "status": "finished", "rung": "better" if is_better else card["rung"], "better": is_better},
                        {"role": "guard", "status": "finished", "rung": "no_breakage", "better": False},
                    ],
                    pre_registered_claim="better",
                )
                if grp["approved"]:
                    group_approve_hits += 1
            rate = better_hits / runs
            ub = upper_bound_95(better_hits, runs)
            grp_ub = upper_bound_95(group_approve_hits, runs)
            worst_ub = max(worst_ub, ub, grp_ub)
            cells.append({
                "workload": w_name,
                "n": n,
                "runs": runs,
                "better_rate": round(rate, 4),
                "better_ub95": round(ub, 4),
                "group_approve_rate": round(group_approve_hits / runs, 4),
                "group_approve_ub95": round(grp_ub, 4),
                "passed": ub <= ALPHA and grp_ub <= ALPHA,
            })
    return {
        "test": "T1_null_control",
        "runs_per_cell": runs,
        "worst_ub95": round(worst_ub, 4),
        "passed": all(c["passed"] for c in cells),
        "cells": cells,
    }


def simulate_t2_t3_power_and_coverage(
    *,
    runs: int = QUICK_RUNS,
    k: int = 5,
    margin: float = 0.05,
    master_seed: str = DEFAULT_MASTER_SEED,
) -> dict[str, Any]:
    """T2 (power to detect planted gains) + T3 (95% interval coverage for sampled tasks & full workload)."""
    scenarios = (
        ("customer_mix", 46, 0.05, "even"),
        ("customer_mix", 110, 0.05, "even"),
        ("live_mix", 110, 0.05, "even"),
        ("mostly_easy", 20, 0.05, "even"),
        ("mostly_easy", 46, 0.05, "even"),
        ("mostly_easy", 110, 0.05, "even"),
        ("customer_mix", 46, 0.10, "even"),
        ("customer_mix", 46, 0.15, "hard_only"),
        ("customer_mix", 46, 0.20, "mixed_tradeoff"),
    )
    cells: list[dict[str, Any]] = []
    for w_name, n, gain, mode in scenarios:
        wl = WORKLOADS[w_name]
        rng = random.Random(derive_seed(master_seed, "T2T3", w_name, n, gain, mode))
        better_hits = 0
        suite_cov_hits = 0
        workload_cov_hits = 0
        cov_denom = 0
        for i in range(runs):
            base_ps, cand_ps, true_wl_gain = _sample_task_pair_probs(
                rng, wl, n, target_gain=gain, effect_mode=mode
            )
            true_suite_gain = sum(q - p for p, q in zip(base_ps, cand_ps)) / n
            d = {
                f"t{j}": (_binom(rng, k, q) - _binom(rng, k, p)) / k
                for j, (p, q) in enumerate(zip(base_ps, cand_ps))
            }
            is_better, card = _eval_better_and_interval(
                d,
                seed=derive_seed(master_seed, "T2T3_ladder", w_name, n, gain, mode, i),
                margin=margin,
            )
            if is_better:
                better_hits += 1
            stats = card["stats"]
            lo, hi = stats.get("ci_low"), stats.get("ci_high")
            if lo is not None and hi is not None:
                cov_denom += 1
                if lo <= true_suite_gain <= hi:
                    suite_cov_hits += 1
                if lo <= true_wl_gain <= hi:
                    workload_cov_hits += 1
        cells.append({
            "workload": w_name,
            "n": n,
            "gain": gain,
            "effect_mode": mode,
            "runs": runs,
            "better_rate": round(better_hits / runs, 4),
            "suite_coverage": round(suite_cov_hits / max(cov_denom, 1), 4),
            "workload_coverage": round(workload_cov_hits / max(cov_denom, 1), 4),
        })
    return {
        "test": "T2_T3_power_and_coverage",
        "runs_per_cell": runs,
        "cells": cells,
    }


def simulate_t4_wobble_stress(
    *,
    runs: int = QUICK_RUNS,
    suite_sizes: Sequence[int] = (46, 110),
    wobble_sds: Sequence[float] = (0.0, 0.011, 0.021, 0.032, 0.053),
    k: int = 5,
    margin: float = 0.05,
    master_seed: str = DEFAULT_MASTER_SEED,
) -> dict[str, Any]:
    """T4: run-to-run arm shock tolerance under no real change."""
    wl = WORKLOADS["customer_mix"]
    cells: list[dict[str, Any]] = []
    tolerances: dict[int, float] = {}
    for n in suite_sizes:
        max_passing_sd = 0.0
        for sd in wobble_sds:
            rng = random.Random(derive_seed(master_seed, "T4", n, sd))
            better_hits = 0
            for i in range(runs):
                ps, _, _ = _sample_task_pair_probs(rng, wl, n, target_gain=0.0)
                shock_base = rng.gauss(0.0, sd) if sd > 0.0 else 0.0
                shock_cand = rng.gauss(0.0, sd) if sd > 0.0 else 0.0
                d = {
                    f"t{j}": (
                        _binom(rng, k, min(max(p + shock_cand, 0.0), 1.0))
                        - _binom(rng, k, min(max(p + shock_base, 0.0), 1.0))
                    )
                    / k
                    for j, p in enumerate(ps)
                }
                is_better, _ = _eval_better_and_interval(
                    d, seed=derive_seed(master_seed, "T4_ladder", n, sd, i), margin=margin
                )
                if is_better:
                    better_hits += 1
            ub = upper_bound_95(better_hits, runs)
            passed = ub <= ALPHA
            if passed:
                max_passing_sd = max(max_passing_sd, sd)
            cells.append({
                "n": n,
                "wobble_sd": sd,
                "runs": runs,
                "false_better_rate": round(better_hits / runs, 4),
                "false_better_ub95": round(ub, 4),
                "within_5pct_bar": passed,
            })
        tolerances[n] = max_passing_sd
    return {
        "test": "T4_wobble_stress",
        "runs_per_cell": runs,
        "tolerances_by_n": tolerances,
        "cells": cells,
    }


def simulate_t5_grader_leniency_stress(
    *,
    runs: int = QUICK_RUNS,
    suite_sizes: Sequence[int] = (46, 110),
    extra_false_pass_rates: Sequence[float] = (0.0, 0.02, 0.05, 0.10),
    k: int = 5,
    margin: float = 0.05,
    master_seed: str = DEFAULT_MASTER_SEED,
) -> dict[str, Any]:
    """T5: differential grader leniency favouring candidate's failed attempts."""
    wl = WORKLOADS["customer_mix"]
    cells: list[dict[str, Any]] = []
    tolerances: dict[int, float] = {}
    for n in suite_sizes:
        max_passing = 0.0
        for fp_extra in extra_false_pass_rates:
            rng = random.Random(derive_seed(master_seed, "T5", n, fp_extra))
            better_hits = 0
            for i in range(runs):
                ps, _, _ = _sample_task_pair_probs(rng, wl, n, target_gain=0.0)
                d: dict[str, float] = {}
                for j, p in enumerate(ps):
                    base_pass = _binom(rng, k, p)
                    cand_true_pass = _binom(rng, k, p)
                    cand_false_pass = _binom(rng, k - cand_true_pass, fp_extra)
                    d[f"t{j}"] = ((cand_true_pass + cand_false_pass) - base_pass) / k
                is_better, _ = _eval_better_and_interval(
                    d, seed=derive_seed(master_seed, "T5_ladder", n, fp_extra, i), margin=margin
                )
                if is_better:
                    better_hits += 1
            ub = upper_bound_95(better_hits, runs)
            passed = ub <= ALPHA
            if passed:
                max_passing = max(max_passing, fp_extra)
            cells.append({
                "n": n,
                "extra_false_pass": fp_extra,
                "runs": runs,
                "false_better_rate": round(better_hits / runs, 4),
                "false_better_ub95": round(ub, 4),
                "within_5pct_bar": passed,
            })
        tolerances[n] = max_passing
    return {
        "test": "T5_grader_leniency_stress",
        "runs_per_cell": runs,
        "tolerances_by_n": tolerances,
        "cells": cells,
    }


def simulate_t6_invalid_exclusion_stress(
    *,
    runs: int = QUICK_RUNS,
    suite_sizes: Sequence[int] = (46, 110),
    drop_fail_shares: Sequence[float] = (0.0, 0.05, 0.10, 0.15, 0.20),
    k: int = 5,
    margin: float = 0.05,
    master_seed: str = DEFAULT_MASTER_SEED,
) -> dict[str, Any]:
    """T6: asymmetric dropping of candidate failed attempts as invalid (excluded instead of failed)."""
    wl = WORKLOADS["customer_mix"]
    cells: list[dict[str, Any]] = []
    tolerances: dict[int, float] = {}
    for n in suite_sizes:
        max_passing = 0.0
        for drop_share in drop_fail_shares:
            rng = random.Random(derive_seed(master_seed, "T6", n, drop_share))
            better_hits = 0
            for i in range(runs):
                ps, _, _ = _sample_task_pair_probs(rng, wl, n, target_gain=0.0)
                d: dict[str, float] = {}
                for j, p in enumerate(ps):
                    base_rate = _binom(rng, k, p) / k
                    cand_pass = _binom(rng, k, p)
                    cand_fail = k - cand_pass
                    dropped = _binom(rng, cand_fail, drop_share)
                    valid_k = k - dropped
                    if valid_k > 0:
                        d[f"t{j}"] = (cand_pass / valid_k) - base_rate
                if len(d) < 2:
                    continue
                is_better, _ = _eval_better_and_interval(
                    d, seed=derive_seed(master_seed, "T6_ladder", n, drop_share, i), margin=margin
                )
                if is_better:
                    better_hits += 1
            ub = upper_bound_95(better_hits, runs)
            passed = ub <= ALPHA
            if passed:
                max_passing = max(max_passing, drop_share)
            cells.append({
                "n": n,
                "drop_fail_share": drop_share,
                "runs": runs,
                "false_better_rate": round(better_hits / runs, 4),
                "false_better_ub95": round(ub, 4),
                "within_5pct_bar": passed,
            })
        tolerances[n] = max_passing
    return {
        "test": "T6_invalid_exclusion_stress",
        "runs_per_cell": runs,
        "tolerances_by_n": tolerances,
        "cells": cells,
    }


def simulate_t7_repeated_tries_protection(
    *,
    runs: int = QUICK_RUNS,
    tries: int = 5,
    n: int = 46,
    k: int = 5,
    margin: float = 0.05,
    master_seed: str = DEFAULT_MASTER_SEED,
) -> dict[str, Any]:
    """T7: operator p-hacking with 5 tries vs shipped plan_check / single-measure pre-registration."""
    wl = WORKLOADS["customer_mix"]
    rng = random.Random(derive_seed(master_seed, "T7", tries, n, k))
    unprotected_hits = 0
    protected_hits = 0
    for i in range(runs):
        any_better = False
        first_registered_better = False
        for t in range(tries):
            ps, _, _ = _sample_task_pair_probs(rng, wl, n, target_gain=0.0)
            d = {
                f"t{j}": (_binom(rng, k, p) - _binom(rng, k, p)) / k
                for j, p in enumerate(ps)
            }
            is_better, _ = _eval_better_and_interval(
                d, seed=derive_seed(master_seed, "T7_ladder", i, t), margin=margin
            )
            if is_better:
                any_better = True
            # Only the single pre-registered attempt (t == 0, matching plan_check) may support approval.
            plan_check = "ok" if t == 0 else "mismatch:extra_try"
            mismatch = bool(measurement_group.plan_check_mismatch_fields(plan_check))
            if t == 0 and not mismatch and is_better:
                first_registered_better = True
        if any_better:
            unprotected_hits += 1
        if first_registered_better:
            protected_hits += 1
    prot_ub = upper_bound_95(protected_hits, runs)
    return {
        "test": "T7_repeated_tries",
        "runs": runs,
        "tries": tries,
        "unprotected_false_better": round(unprotected_hits / runs, 4),
        "protected_false_better": round(protected_hits / runs, 4),
        "protected_ub95": round(prot_ub, 4),
        "passed": prot_ub <= ALPHA and (unprotected_hits / runs) > 0.07,
    }


def simulate_t8_grader_checks_coverage(
    *,
    runs: int = 1000,
    sample_n: int = 30,
    planted_rates: Sequence[float] = (0.05, 0.15, 0.25),
    master_seed: str = DEFAULT_MASTER_SEED,
) -> dict[str, Any]:
    """T8: faithfulness Clopper-Pearson intervals cover planted grader defect rates >= 93% + 95% detectable defect rate."""
    cells: list[dict[str, Any]] = []
    for rate in planted_rates:
        rng = random.Random(derive_seed(master_seed, "T8", sample_n, rate))
        covered = 0
        for i in range(runs):
            # Simulate `sample_n` grader-pass items reviewed by a human; `rate` are false passes ("wrong").
            false_passes = _binom(rng, sample_n, rate)
            obs = [
                {
                    "measurement": f"m-{i}",
                    "suite_digest": "d1",
                    "sample_key": f"k-{j}",
                    "setup": "candidate",
                    "grader": "pass",
                    "value": "wrong" if j < false_passes else "as_is",
                    "human": True,
                }
                for j in range(sample_n)
            ]
            summ = faithfulness.summarize(obs)
            lo, hi = summ["candidate"]["fp_ci"]
            if lo <= rate <= hi:
                covered += 1
        cells.append({
            "planted_false_pass_rate": rate,
            "sample_n": sample_n,
            "runs": runs,
            "coverage": round(covered / runs, 4),
            "passed": (covered / runs) >= 0.93,
        })
    # Minimum defect rate caught with 95% power at sample_n checked passes: 1 - 0.05^(1/sample_n).
    min_detectable_95 = 1.0 - (0.05 ** (1.0 / sample_n))
    return {
        "test": "T8_grader_checks",
        "sample_n": sample_n,
        "min_detectable_defect_95pct_power": round(min_detectable_95, 4),
        "passed": all(c["passed"] for c in cells) and 0.08 <= min_detectable_95 <= 0.12,
        "cells": cells,
    }


def simulate_t9_judge_alignment_audit_honesty(
    *,
    runs: int = 500,
    n_candidates: int = 8,
    n_labels: int = 40,
    true_error: float = 0.20,
    master_seed: str = DEFAULT_MASTER_SEED,
) -> dict[str, Any]:
    """T9: picking best of M candidate judges on one set flatters error; fresh disjoint audit stays honest."""
    rng = random.Random(derive_seed(master_seed, "T9", n_candidates, n_labels, true_error))
    in_sample_errors: list[float] = []
    fresh_audit_errors: list[float] = []

    # Verify shipped judge.partition_judge_labels strictly separates alignment vs audit & rejects overlap.
    sample_rows = [
        {"source_dataset": "faithfulness_review", "record_ref": f"a-{j}", "question": "faithfulness_verdict", "value": "as_is", "label_split": "alignment"}
        for j in range(5)
    ] + [
        {"source_dataset": "faithfulness_review", "record_ref": f"u-{j}", "question": "faithfulness_verdict", "value": "as_is", "label_split": "audit"}
        for j in range(5)
    ]
    align_rows = judge.select_alignment_labels(sample_rows)
    audit_rows = judge.select_audit_labels(sample_rows)
    assert len(align_rows) == 5 and len(audit_rows) == 5

    for _ in range(runs):
        # All M candidates have identical true error; pick the one with lowest observed error on selection set.
        best_sel_err = min(_binom(rng, n_labels, true_error) / n_labels for _ in range(n_candidates))
        fresh_err = _binom(rng, n_labels, true_error) / n_labels
        in_sample_errors.append(best_sel_err)
        fresh_audit_errors.append(fresh_err)

    mean_in_sample = sum(in_sample_errors) / runs
    mean_fresh = sum(fresh_audit_errors) / runs
    return {
        "test": "T9_judge_alignment_audit_honesty",
        "runs": runs,
        "n_candidates": n_candidates,
        "n_labels": n_labels,
        "true_error": true_error,
        "mean_reused_selection_error": round(mean_in_sample, 4),
        "mean_fresh_audit_error": round(mean_fresh, 4),
        "flattery_bias": round(true_error - mean_in_sample, 4),
        "passed": (mean_in_sample < true_error - 0.04) and (abs(mean_fresh - true_error) <= 0.015),
    }


def simulate_t11_end_to_end_path(
    *,
    runs: int = 1000,
    k: int = 5,
    margin: float = 0.05,
    master_seed: str = DEFAULT_MASTER_SEED,
) -> dict[str, Any]:
    """T11: end-to-end value path driving real `plan_suite.plan_decide` -> `gate.ladder` -> `measurement_group`."""
    wl = WORKLOADS["customer_mix"]
    # Calibrate 20 tasks from customer_mix and size via shipped plan_suite.plan_decide for +10 pts gain.
    cal_rng = random.Random(derive_seed(master_seed, "T11_cal"))
    cal_ps, _, _ = _sample_task_pair_probs(cal_rng, wl, 20, target_gain=0.0)
    cal_counts = [(_binom(cal_rng, k, p), k) for p in cal_ps]
    plan = plan_suite.plan_decide(
        calibration_counts=cal_counts,
        sample_manifest={
            "seed": f"{master_seed}-T11-sample",
            "draw_count": len(cal_counts),
            "selection_rule": "random_window",
            "frame_start": "2026-11-01T00:00:00Z",
            "frame_end": "2026-12-01T00:00:00Z",
        },
        target_gain=0.10,
        margin=margin,
        margin_rationale="Part B T11 simulated tolerance",
        k=k,
        k_c=k,
        anchors_specified=True,
        B=200,
        seed=derive_seed(master_seed, "T11_plan") % (2**31 - 1),
    )
    planned_n = int(plan["n"])
    assert plan_suite.verify_plan_record(plan["plan_record"]) == []

    results_by_gain: dict[str, dict[str, Any]] = {}
    for label, gain in (("null", 0.0), ("gain_10pts", 0.10)):
        rng = random.Random(derive_seed(master_seed, "T11_run", label, planned_n))
        approved_hits = 0
        for i in range(runs):
            base_ps, cand_ps, _ = _sample_task_pair_probs(rng, wl, planned_n, target_gain=gain)
            d = {
                f"t{j}": (_binom(rng, k, q) - _binom(rng, k, p)) / k
                for j, (p, q) in enumerate(zip(base_ps, cand_ps))
            }
            is_better, card = _eval_better_and_interval(
                d, seed=derive_seed(master_seed, "T11_ladder", label, i), margin=margin
            )
            grp = measurement_group.combine_group_verdicts(
                [
                    {"role": "value", "status": "finished", "rung": "better" if is_better else card["rung"], "better": is_better},
                    {"role": "guard", "status": "finished", "rung": "no_breakage", "better": False},
                ],
                pre_registered_claim="better",
            )
            if grp["approved"]:
                approved_hits += 1
        ub = upper_bound_95(approved_hits, runs)
        results_by_gain[label] = {
            "runs": runs,
            "planned_n": planned_n,
            "approve_rate": round(approved_hits / runs, 4),
            "approve_ub95": round(ub, 4),
        }
    return {
        "test": "T11_end_to_end_path",
        "planned_n": planned_n,
        "results": results_by_gain,
        "passed": (
            results_by_gain["null"]["approve_ub95"] <= ALPHA
            and results_by_gain["gain_10pts"]["approve_rate"] >= 0.80
        ),
    }


def simulate_t12_resampled_real_shape(
    *,
    runs: int = QUICK_RUNS,
    n: int = 46,
    k: int = 5,
    margin: float = 0.05,
    master_seed: str = DEFAULT_MASTER_SEED,
) -> dict[str, Any]:
    """T12: resample realistic calibrated-like pass rates into paired runs (null vs planted +15pt drop/gain)."""
    rng = random.Random(derive_seed(master_seed, "T12", n, k))
    null_better = 0
    planted_better = 0
    for i in range(runs):
        sampled = [rng.choice(CALIBRATED_LIKE_POOL) for _ in range(n)]
        # Null pair
        d_null = {
            f"t{j}": (_binom(rng, k, p) - _binom(rng, k, p)) / k
            for j, p in enumerate(sampled)
        }
        is_b0, _ = _eval_better_and_interval(
            d_null, seed=derive_seed(master_seed, "T12_null", i), margin=margin
        )
        if is_b0:
            null_better += 1
        # Planted +15pt lift via failing 20% of baseline passes
        d_gain = {}
        for j, p in enumerate(sampled):
            cand_p = p
            base_p = p * 0.80
            d_gain[f"t{j}"] = (_binom(rng, k, cand_p) - _binom(rng, k, base_p)) / k
        is_b1, _ = _eval_better_and_interval(
            d_gain, seed=derive_seed(master_seed, "T12_gain", i), margin=margin
        )
        if is_b1:
            planted_better += 1
    null_ub = upper_bound_95(null_better, runs)
    return {
        "test": "T12_resampled_real_shape",
        "runs": runs,
        "n": n,
        "null_false_better": round(null_better / runs, 4),
        "null_ub95": round(null_ub, 4),
        "planted_better_rate": round(planted_better / runs, 4),
        "passed": null_ub <= ALPHA and (planted_better / runs) >= 0.80,
    }


def simulate_anchor_false_broken(
    *,
    runs: int = QUICK_RUNS,
    k_values: Sequence[int] = (5, 20),
    n_anchors: int = 3,
    anchor_pass_prob: float = 0.976,
    master_seed: str = DEFAULT_MASTER_SEED,
) -> dict[str, Any]:
    """Anchor-rule OC check (E1.5 / H6): false Broken rate via shipped `gate.stable_failures` as k scales."""
    anchors = {f"anchor_{j}" for j in range(n_anchors)}
    base = {t: (20, 20) for t in anchors}
    cells: list[dict[str, Any]] = []
    for k in k_values:
        rng = random.Random(derive_seed(master_seed, "ANCHOR", k, n_anchors, anchor_pass_prob))
        broken = 0
        for _ in range(runs):
            cand = {t: (_binom(rng, k, anchor_pass_prob), k) for t in anchors}
            if gate.stable_failures(cand, base, anchors=anchors):
                broken += 1
        cells.append({
            "k": k,
            "n_anchors": n_anchors,
            "anchor_pass_prob": anchor_pass_prob,
            "runs": runs,
            "false_broken_rate": round(broken / runs, 4),
        })
    return {
        "test": "anchor_false_broken_oc",
        "cells": cells,
    }


def _git_provenance(repo_dir: Path = HARBOR_DIR) -> tuple[str, str]:
    """Return `(git_commit, git_tree)` for a clean tree, or `('dirty', 'dirty')` if uncommitted edits exist."""
    try:
        status = subprocess.check_output(
            ["git", "-C", str(repo_dir), "status", "--porcelain"], text=True, stderr=subprocess.DEVNULL
        ).strip()
        if status:
            return "dirty", "dirty"
        commit = subprocess.check_output(
            ["git", "-C", str(repo_dir), "rev-parse", "HEAD"], text=True, stderr=subprocess.DEVNULL
        ).strip()
        tree = subprocess.check_output(
            ["git", "-C", str(repo_dir), "rev-parse", "HEAD^{tree}"], text=True, stderr=subprocess.DEVNULL
        ).strip()
        return commit, tree
    except Exception:
        return "unknown", "unknown"


def run_suite(*, grid: str = "quick", master_seed: str = DEFAULT_MASTER_SEED) -> dict[str, Any]:
    """Execute the full Part B simulation suite for `grid` ('quick' = 2,000, 'full' = 10,000)."""
    if grid not in ("quick", "full"):
        raise ValueError(f"invalid grid {grid!r}: expected 'quick' or 'full'")
    runs = QUICK_RUNS if grid == "quick" else FULL_RUNS
    t0 = time.monotonic()
    git_sha, git_tree = _git_provenance(HARBOR_DIR)

    report: dict[str, Any] = {
        "schema": "cap_part_b_sims_v1",
        "grid": grid,
        "runs_per_cell": runs,
        "master_seed": master_seed,
        "git_commit": git_sha,
        "git_tree": git_tree,
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "results": {
            "T1": simulate_t1_null_control(runs=runs, master_seed=master_seed),
            "T2_T3": simulate_t2_t3_power_and_coverage(runs=runs, master_seed=master_seed),
            "T4": simulate_t4_wobble_stress(runs=runs, master_seed=master_seed),
            "T5": simulate_t5_grader_leniency_stress(runs=runs, master_seed=master_seed),
            "T6": simulate_t6_invalid_exclusion_stress(runs=runs, master_seed=master_seed),
            "T7": simulate_t7_repeated_tries_protection(runs=runs, master_seed=master_seed),
            "T8": simulate_t8_grader_checks_coverage(runs=min(runs, 2000), master_seed=master_seed),
            "T9": simulate_t9_judge_alignment_audit_honesty(runs=min(runs, 2000), master_seed=master_seed),
            "T11": simulate_t11_end_to_end_path(runs=min(runs, 2000 if grid == "full" else 1000), master_seed=master_seed),
            "T12": simulate_t12_resampled_real_shape(runs=runs, master_seed=master_seed),
            "anchor_oc": simulate_anchor_false_broken(runs=runs, master_seed=master_seed),
        },
    }
    report["elapsed_seconds"] = round(time.monotonic() - t0, 2)
    return report


def main(argv: Sequence[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Run Part B operating-characteristic simulations against shipped gate code.")
    p.add_argument("--grid", choices=("quick", "full"), default="quick")
    p.add_argument("--seed", default=DEFAULT_MASTER_SEED)
    p.add_argument("--out", default="", help="Optional path to write JSON report")
    a = p.parse_args(argv)
    report = run_suite(grid=a.grid, master_seed=a.seed)
    rendered = json.dumps(report, indent=2, sort_keys=True)
    if a.out:
        out_path = Path(a.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(rendered + "\n", encoding="utf-8")
    print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
