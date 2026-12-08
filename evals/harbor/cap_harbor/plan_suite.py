"""Suite planner (Release Q, E6) implementing packets/harnessops-paper/planner-spec-v1.1.md.

Turns an adopter's goal and random calibration sample into a suite design for DECIDE, GUARD, SAFE, and DIAGNOSE,
and writes plain-YAML suite profile fields accepted by evals/harbor/gate.py:load_profile.

Stage 2 simulations call the installed gate functions directly (gate.differences, gate.stable_failures,
gate.suite_informativeness, gate.ladder) — never a re-implementation.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# Ensure evals/harbor is importable for `cap_harbor` and `gate` when invoked via cap_kit_evals.run().
_HARBOR_DIR = str(Path(__file__).resolve().parent.parent)
if _HARBOR_DIR not in sys.path:
    sys.path.insert(0, _HARBOR_DIR)

from cap_harbor.session_review import (  # noqa: E402
    DRAW_FRAME_FIELD,
    DRAW_REQUESTER_TYPE,
    format_utc_timestamp,
    parse_utc_timestamp,
)

# Per-task build cost benchmarks from engineering-appendix.md §7.
BUILD_MINUTES_LOW = 19
BUILD_MINUTES_HIGH = 26
BUILD_OPUS_USD_PER_TASK = 2.81
DEFAULT_PILOT_DRAWS = 200_000
DEFAULT_STAGE2_B = 2000
DEFAULT_GRID_POINTS = 6
DEFAULT_BOOTSTRAPS = 1000
NO_ANCHOR_STABLE_MIN = 15


@dataclass(frozen=True)
class PoolComponent:
    """One uniform component of a pass-rate mixture: weight w on U(low, high)."""

    weight: float
    low: float
    high: float


@dataclass(frozen=True)
class PoolMixture:
    """Mixture of uniform pass-rate components (used in tests and labelled parametric previews)."""

    components: tuple[PoolComponent, ...]

    def __post_init__(self) -> None:
        if not self.components:
            raise ValueError("pool_mixture must have at least one component")
        total = sum(c.weight for c in self.components)
        if total <= 0 or not math.isfinite(total):
            raise ValueError("pool_mixture weights must sum to a positive finite number")
        for c in self.components:
            if c.weight < 0 or not (0.0 <= c.low <= c.high <= 1.0):
                raise ValueError(f"invalid pool_mixture component: {c!r}")

    def sample(self, rng: random.Random) -> float:
        total = sum(c.weight for c in self.components)
        u = rng.random() * total
        acc = 0.0
        for c in self.components:
            acc += c.weight
            if u <= acc:
                return c.low if c.low == c.high else rng.uniform(c.low, c.high)
        last = self.components[-1]
        return last.low if last.low == last.high else rng.uniform(last.low, last.high)

    def ceiling_component(self) -> PoolComponent:
        return max(self.components, key=lambda c: (c.high, c.low))


# Named benchmark mixtures from planner-spec-v1.1.md §3.
POOL_WL93 = PoolMixture((
    PoolComponent(0.93, 0.95, 1.00),
    PoolComponent(0.04, 0.00, 0.10),
    PoolComponent(0.03, 0.20, 0.80),
))
POOL_ALLCEIL = PoolMixture((PoolComponent(1.00, 0.95, 1.00),))
POOL_WL93_CEIL1 = PoolMixture((
    PoolComponent(0.93, 1.00, 1.00),
    PoolComponent(0.04, 0.00, 0.10),
    PoolComponent(0.03, 0.20, 0.80),
))
POOL_M2 = PoolMixture((
    PoolComponent(0.60, 0.95, 1.00),
    PoolComponent(0.30, 0.00, 0.10),
    PoolComponent(0.10, 0.20, 0.80),
))
POOL_MX = PoolMixture((
    PoolComponent(0.65, 0.95, 1.00),
    PoolComponent(0.12, 0.00, 0.10),
    PoolComponent(0.23, 0.20, 0.80),
))

NAMED_POOLS: dict[str, PoolMixture] = {
    "WL93": POOL_WL93,
    "ALLCEIL": POOL_ALLCEIL,
    "WL93_CEIL1": POOL_WL93_CEIL1,
    "M2": POOL_M2,
    "MX": POOL_MX,
}


def _norm_ppf(p: float) -> float:
    """Inverse standard normal CDF (Acklam rational approximation, |err| < 1.15e-9)."""
    if not (0.0 < p < 1.0):
        raise ValueError(f"probability must be in (0, 1), got {p!r}")
    a = (
        -3.969683028665376e01, 2.209460984245205e02, -2.759285104469687e02,
        1.383577518672690e02, -3.066479806614716e01, 2.506628277459239e00,
    )
    b = (
        -5.447609879822406e01, 1.615858368580409e02, -1.556989798598866e02,
        6.680131188771972e01, -1.328068155288572e01,
    )
    c = (
        -7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e00,
        -2.549732539343734e00, 4.374664141464968e00, 2.938163982698783e00,
    )
    d = (7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e00, 3.754408661907416e00)
    p_low = 0.02425
    p_high = 1.0 - p_low
    if p < p_low:
        q = math.sqrt(-2.0 * math.log(p))
        return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
            (((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0
        )
    if p <= p_high:
        q = p - 0.5
        r = q * q
        return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (
            ((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1.0
        )
    q = math.sqrt(-2.0 * math.log(1.0 - p))
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
        (((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0
    )


def _binom_draw(rng: random.Random, k: int, p: float) -> int:
    if p <= 0.0:
        return 0
    if p >= 1.0:
        return k
    if k <= 25:
        r = rng.random
        return sum(1 for _ in range(k) if r() < p)
    # Normal/direct fallback for larger k (B >= 2000 bootstrap counts).
    if k * p >= 15.0 and k * (1.0 - p) >= 15.0:
        x = round(rng.gauss(k * p, math.sqrt(k * p * (1.0 - p))))
        return max(0, min(k, x))
    r = rng.random
    return sum(1 for _ in range(k) if r() < p)


def _normalize_calibration_counts(
    calibration_counts: Sequence[int | tuple[int, int]],
    k_c: int = 5,
) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    for item in calibration_counts:
        if isinstance(item, tuple):
            x, n = int(item[0]), int(item[1])
        else:
            x, n = int(item), int(k_c)
        if n <= 0 or not (0 <= x <= n):
            raise ValueError(f"invalid calibration count ({x}, {n})")
        out.append((x, n))
    return out


def _sample_p(
    rng: random.Random,
    *,
    cal_counts: list[tuple[int, int]] | None = None,
    pool_mixture: PoolMixture | None = None,
) -> float:
    if cal_counts is not None:
        x, n = rng.choice(cal_counts)
        return rng.betavariate(x + 0.5, n - x + 0.5)
    if pool_mixture is not None:
        return pool_mixture.sample(rng)
    raise ValueError("either calibration_counts or pool_mixture is required")


def _sigmoid(z: float) -> float:
    if z >= 0:
        ez = math.exp(-z)
        return 1.0 / (1.0 + ez)
    ez = math.exp(z)
    return ez / (1.0 + ez)


def _apply_logit_shift(p: float, shift: float) -> float:
    if p <= 0.0:
        return 0.0
    if p >= 1.0:
        return 1.0
    return _sigmoid(math.log(p / (1.0 - p)) + shift)


def _solve_logit_shift(ps: Sequence[float], target_gain: float) -> float:
    """Find constant log-odds shift delta_logit such that mean(q - p) == target_gain."""
    if abs(target_gain) < 1e-12:
        return 0.0
    max_gain = sum((1.0 - p) for p in ps if 0.0 < p < 1.0) / len(ps)
    min_gain = -sum(p for p in ps if 0.0 < p < 1.0) / len(ps)
    if target_gain >= max_gain - 1e-9:
        raise ValueError(f"target_gain {target_gain:.4f} exceeds maximum achievable gain {max_gain:.4f} on this pool")
    if target_gain <= min_gain + 1e-9:
        raise ValueError(f"target_gain {target_gain:.4f} is below minimum achievable change {min_gain:.4f} on this pool")
    lo, hi = -25.0, 25.0
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        mean_diff = sum(_apply_logit_shift(p, mid) - p for p in ps) / len(ps)
        if mean_diff < target_gain:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi)


def _make_q_sampler(
    *,
    effect_shape: str,
    target_gain: float | None,
    c: float | None,
    sd: float,
    pilot_ps: Sequence[float],
):
    if effect_shape == "logit_uniform":
        if target_gain is None or not (-1.0 < target_gain < 1.0) or target_gain == 0.0:
            raise ValueError("logit_uniform requires a non-zero target_gain in (-1, 1)")
        shift = _solve_logit_shift(pilot_ps, target_gain)

        def q_fn(p: float, _rng: random.Random) -> float:
            return _apply_logit_shift(p, shift)

        return q_fn, {"shift": shift}
    if effect_shape == "additive_clipped":
        if c is None:
            raise ValueError("additive_clipped requires c (per-task shift)")
        if sd < 0:
            raise ValueError("additive_clipped sd must be >= 0")

        def q_fn(p: float, rng: random.Random) -> float:
            delta = c + (sd * rng.gauss(0.0, 1.0) if sd > 0.0 else 0.0)
            return min(1.0, max(0.0, p + delta))

        return q_fn, {"c": c, "sd": sd}
    raise ValueError(f"unknown effect_shape {effect_shape!r}: expected 'logit_uniform' or 'additive_clipped'")


def _check_sample_manifest(sample_manifest: dict[str, Any] | None) -> bool:
    if not isinstance(sample_manifest, dict):
        return False
    seed = sample_manifest.get("seed")
    draw_count = sample_manifest.get("draw_count")
    selection_rule = sample_manifest.get("selection_rule")
    return (
        isinstance(seed, str)
        and bool(seed.strip())
        and isinstance(draw_count, int)
        and not isinstance(draw_count, bool)
        and draw_count >= 1
        and isinstance(selection_rule, str)
        and bool(selection_rule.strip())
    )


def min_boundary_tie_attempts(margin: float, alpha: float = 0.05) -> int:
    """Minimum pooled attempts N = n * k_min for an all-boundary tie to read Safe (planner-spec-v1.1.md §4)."""
    return math.ceil(math.log(alpha / 2.0) / math.log(1.0 - margin))


def _eval_gate_at_grid(
    grid_n: Sequence[int],
    *,
    k: int,
    B: int,
    margin: float,
    seed: int,
    cal_counts: list[tuple[int, int]] | None,
    pool_mixture: PoolMixture | None,
    q_fn,
    anchors_mode: str = "empty",
    mode: str = "better",
) -> dict[int, float]:
    """Evaluate P(Better) or P(Safe or Better) or P(Broken) on grid_n using common random numbers
    through the installed gate.differences / gate.stable_failures / gate.suite_informativeness / gate.ladder."""
    import gate

    max_n = max(grid_n)
    sorted_grid = sorted(set(grid_n))
    task_names = [f"t{i}" for i in range(max_n)]
    rng = random.Random(seed)
    hits = {n: 0 for n in sorted_grid}
    anchors = set() if anchors_mode == "empty" else None
    # WP0.3: skip sign-flip when counting Better or Broken (mathematically invariant); keep it for Safe where
    # one-sided p < 0.05 can move a negative-delta draw inside [-margin, 0] from Safe to Worse.
    skip_sf = mode in ("better", "broken")

    for b in range(B):
        xs_a = [0] * max_n
        xs_b = [0] * max_n
        for i in range(max_n):
            p = _sample_p(rng, cal_counts=cal_counts, pool_mixture=pool_mixture)
            q = p if q_fn is None else q_fn(p, rng)
            xs_a[i] = _binom_draw(rng, k, p)
            xs_b[i] = _binom_draw(rng, k, q)

        for n in sorted_grid:
            base = {task_names[i]: (xs_a[i], k) for i in range(n)}
            cand = {task_names[i]: (xs_b[i], k) for i in range(n)}
            d = gate.differences(cand, base)
            stable = gate.stable_failures(cand, base, anchors=anchors)
            info = gate.suite_informativeness(cand, base)
            card = gate.ladder(
                gaps=[],
                has_baseline=True,
                hack_trials=0,
                stable_broken=stable,
                d=d,
                seed=seed + b,
                margin=margin,
                informativeness=info,
                compute_p_when_nonnegative=False,
                skip_signflip=skip_sf,
            )
            if mode == "better":
                if card["rung"] == "safe" and card["better"]:
                    hits[n] += 1
            elif mode == "safe":
                if card["rung"] == "safe":
                    hits[n] += 1
            elif mode == "broken":
                if card["rung"] == "broken":
                    hits[n] += 1
            else:
                raise ValueError(f"unknown mode {mode!r}")

    return {n: hits[n] / B for n in sorted_grid}


def _build_log_grid(lo: int, hi: int, n_points: int = DEFAULT_GRID_POINTS, must_include: Sequence[int] = ()) -> list[int]:
    lo = max(2, int(lo))
    hi = max(lo, int(hi))
    if hi == lo:
        return [lo]
    pts: set[int] = {lo, hi}
    for m in must_include:
        if lo <= m <= hi:
            pts.add(int(m))
    if n_points >= 2:
        log_lo, log_hi = math.log(lo), math.log(hi)
        for i in range(n_points):
            frac = i / max(1, n_points - 1)
            pts.add(max(lo, min(hi, round(math.exp(log_lo + frac * (log_hi - log_lo))))))
    # Ensure at least n_points distinct integers when the range allows it.
    grid = sorted(pts)
    while len(grid) < n_points and len(grid) < (hi - lo + 1):
        # Bisect the widest log gap.
        best_idx = max(range(len(grid) - 1), key=lambda i: math.log(grid[i + 1]) - math.log(grid[i]))
        mid = round(math.sqrt(grid[best_idx] * grid[best_idx + 1]))
        if mid in pts:
            mid = (grid[best_idx] + grid[best_idx + 1]) // 2
        if mid in pts:
            break
        pts.add(mid)
        grid = sorted(pts)
    return grid


def _interpolate_log_n(curve: dict[int, float], target_power: float) -> int | None:
    """Linearly interpolate in log(n) on the evaluated curve and round up to the smallest integer n reaching target_power."""
    ns = sorted(curve)
    if not ns:
        return None
    if curve[ns[0]] >= target_power:
        return ns[0]
    for i in range(len(ns) - 1):
        n1, n2 = ns[i], ns[i + 1]
        p1, p2 = curve[n1], curve[n2]
        if p1 < target_power <= p2:
            if p2 <= p1:
                return n2
            frac = (target_power - p1) / (p2 - p1)
            return max(n1, min(n2, math.ceil(math.exp(math.log(n1) + frac * (math.log(n2) - math.log(n1))))))
    return None


def _bootstrap_n_ci(
    curve: dict[int, float],
    *,
    B: int,
    target_power: float,
    seed: int,
    bootstraps: int = DEFAULT_BOOTSTRAPS,
) -> tuple[int | None, int | None]:
    ns = sorted(curve)
    rng = random.Random(seed ^ 0x5F3759DF)
    samples: list[int] = []
    for _ in range(bootstraps):
        boot_curve = {n: _binom_draw(rng, B, curve[n]) / B for n in ns}
        est = _interpolate_log_n(boot_curve, target_power)
        if est is not None:
            samples.append(est)
    if not samples:
        return None, None
    samples.sort()
    lo_idx = max(0, int(0.025 * len(samples)))
    hi_idx = min(len(samples) - 1, int(0.975 * len(samples)))
    return samples[lo_idx], samples[hi_idx]


def canonical_pre_registration_digest(inputs: dict[str, Any]) -> str:
    payload = json.dumps(inputs, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


# The plan record (WP0.6): what a value suite was pre-registered to show, kept in the suite profile as `plan_record`. Two hashes over
# plain fields. The draw hash covers the pre-registered fields only, so it is the same before the draw and after real counts revise the
# sizing. The launch hash adds the sizing (task count, detection chance, the curve behind it, and whether a stand-in pool gave it).
PLAN_RECORD_SCHEMA_V1 = "value_plan_record/1"
PLAN_RECORD_SCHEMA_V2 = "value_plan_record/2"
VALID_PLAN_RECORD_SCHEMAS = (PLAN_RECORD_SCHEMA_V1, PLAN_RECORD_SCHEMA_V2)
PLAN_RECORD_SCHEMA = PLAN_RECORD_SCHEMA_V1
PLAN_MEASURE = "pass_rate"
PLAN_DRAW_FIELDS = (
    "schema", "measure", "claim", "margin", "margin_rationale", "effect", "attempts", "power", "alpha", "sizing_seed",
    "sample_seed", "frame", "checker_version", "judge_version",
)
PLAN_DRAW_FIELDS_V2 = (*PLAN_DRAW_FIELDS, "mcp_replay_thresholds")
PLAN_SIZING_FIELDS = ("planned_tasks", "detection_chance", "detection_curve", "from_stand_in_pool", "calibration_tasks")
# The order gate.py lists mismatched fields in its `card.plan_check` label.
PLAN_MISMATCH_ORDER = ("measure", "claim", "margin", "attempts", "seed", "frame", "record")


def _draw_fields_for(record: dict[str, Any]) -> tuple[str, ...]:
    return PLAN_DRAW_FIELDS_V2 if record.get("schema") == PLAN_RECORD_SCHEMA_V2 else PLAN_DRAW_FIELDS


def _plan_hash(record: dict[str, Any], fields: Sequence[str]) -> str:
    return canonical_pre_registration_digest({field: record.get(field) for field in fields})


def plan_draw_hash(record: dict[str, Any]) -> str:
    return _plan_hash(record, _draw_fields_for(record))


def plan_launch_hash(record: dict[str, Any]) -> str:
    return _plan_hash(record, (*_draw_fields_for(record), *PLAN_SIZING_FIELDS))


def _verify_mcp_replay_thresholds(value: Any) -> list[str]:
    if not isinstance(value, dict):
        return ["mcp_replay_thresholds must be a mapping for value_plan_record/2"]
    problems: list[str] = []
    if value.get("rule_version") != "v1":
        problems.append("mcp_replay_thresholds.rule_version must be 'v1'")
    for key in ("min_miss_trials", "min_miss_tasks"):
        v = value.get(key)
        if isinstance(v, bool) or not isinstance(v, int) or v < 1:
            problems.append(f"mcp_replay_thresholds.{key} must be a positive integer")
    for key in ("max_arm_gap", "max_arm_unmatched"):
        if not _is_unit_number(value.get(key)):
            problems.append(f"mcp_replay_thresholds.{key} must be a number in (0, 1)")
    return problems


def _is_unit_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and 0 < value < 1


def verify_plan_record(record: Any) -> list[str]:
    """Why a plan record can't be trusted as written, as problems; [] when its schema holds and both hashes match. The sizing isn't
    required here: a stand-in preview has a record for its draw hash before any count exists (see `is_launchable`)."""
    if not isinstance(record, dict):
        return ["the plan record is not a mapping"]
    problems = []
    schema = record.get("schema")
    if schema not in VALID_PLAN_RECORD_SCHEMAS:
        problems.append(f"schema is not one of {', '.join(VALID_PLAN_RECORD_SCHEMAS)}")
    elif schema == PLAN_RECORD_SCHEMA_V2:
        problems.extend(_verify_mcp_replay_thresholds(record.get("mcp_replay_thresholds")))
    if record.get("measure") != PLAN_MEASURE:
        problems.append(f"measure is not {PLAN_MEASURE}")
    if record.get("claim") not in ("better", "safe"):
        problems.append("claim is not better or safe")
    if not _is_unit_number(record.get("margin")):
        problems.append("margin is not a number in (0, 1)")
    if not _is_unit_number(record.get("power")) or not _is_unit_number(record.get("alpha")):
        problems.append("power and alpha must be numbers in (0, 1)")
    attempts = record.get("attempts")
    if isinstance(attempts, bool) or not isinstance(attempts, int) or attempts < 1:
        problems.append("attempts is not a positive integer")
    if not isinstance(record.get("effect"), dict):
        problems.append("effect is not a mapping")
    frame = record.get("frame")
    if not isinstance(frame, dict) or frame.get("field") != DRAW_FRAME_FIELD or frame.get("requester_type") != DRAW_REQUESTER_TYPE:
        problems.append(f"frame is not {DRAW_REQUESTER_TYPE} sessions on {DRAW_FRAME_FIELD}")
    if (record.get("checker_version") is not None and not isinstance(record.get("checker_version"), str)) or (
        record.get("judge_version") is not None and not isinstance(record.get("judge_version"), str)
    ):
        problems.append("checker_version and judge_version must be null or a string")
    if problems:
        return problems
    if record.get("draw_hash") != plan_draw_hash(record):
        problems.append("draw_hash does not match the pre-registered fields")
    if record.get("launch_hash") != plan_launch_hash(record):
        problems.append("launch_hash does not match the record")
    return problems


def is_launchable(record: Any) -> bool:
    """A record a launch can use: it verifies, and its sizing came from calibration counts for a task count the planner reached."""
    if verify_plan_record(record):
        return False
    planned = record.get("planned_tasks")
    return (
        isinstance(planned, int) and not isinstance(planned, bool) and planned >= 1
        and _is_unit_number(record.get("detection_chance"))
        and record.get("from_stand_in_pool") is False
        and bool(record.get("detection_curve"))
    )


def _as_int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def check_launch_record(
    record: Any,
    *,
    measure: str,
    claim: str | None,
    margin: Any,
    attempts: Any,
    sample_seed: str | None,
    window_start: str | None,
    window_end: str | None,
    achieved_tasks: int,
) -> dict[str, Any]:
    """Compare a judged run with its launch record. `plan_check` is `unplanned` when the run carries no pre-registered claim (a calibration,
    self-vs-self or a direct run-now: not a planned measurement), else `mismatch:<fields>` (fields from PLAN_MISMATCH_ORDER; any one refuses),
    else `short:<achieved>/<planned>` (fewer tasks judged than planned), else `ok:<achieved>/<planned>`; `none` when there is no record.
    The planned detection chance stays on card.planned_power; the achieved count is only ever reported here."""
    if record is None:
        return {"plan_check": "none", "mismatch": []}
    mismatch = []
    if measure != record.get("measure"):
        mismatch.append("measure")
    if claim and claim != record.get("claim"):
        mismatch.append("claim")
    margin_ok = _is_unit_number(margin) and _is_unit_number(record.get("margin")) and float(margin) == float(record["margin"])
    if not margin_ok:
        mismatch.append("margin")
    attempts_int = _as_int(attempts)
    if attempts_int is None or attempts_int != record.get("attempts"):
        mismatch.append("attempts")
    if record.get("sample_seed") is not None and str(sample_seed or "") != str(record["sample_seed"]):
        mismatch.append("seed")
    frame = record.get("frame") if isinstance(record.get("frame"), dict) else {}
    if frame.get("start") is not None or frame.get("end") is not None:
        if (window_start, window_end) != (frame.get("start"), frame.get("end")):
            mismatch.append("frame")
    problems = verify_plan_record(record)
    if problems or not is_launchable(record):
        mismatch.append("record")
    mismatch = [field for field in PLAN_MISMATCH_ORDER if field in mismatch]
    planned = record.get("planned_tasks")
    if not claim:
        label = "unplanned"
    elif mismatch:
        label = "mismatch:" + ",".join(mismatch)
    elif isinstance(planned, int) and achieved_tasks < planned:
        label = f"short:{achieved_tasks}/{planned}"
    else:
        label = f"ok:{achieved_tasks}/{planned}"
    return {"plan_check": label, "mismatch": mismatch}


def check_draw_against_record(record: dict[str, Any], manifest: dict[str, Any], *, pre_registration_digest: str) -> list[str]:
    """What stops a value plan's record from matching the draw it was adopted with (empty when it does): the draw row's digest is the
    record's draw hash, the record is launchable (sized from calibration counts, not a stand-in pool), the sample seed matches, and the
    window the draw framed on is the record's frame."""
    problems = list(verify_plan_record(record))
    if not problems and not is_launchable(record):
        problems.append("the plan record is not launchable (sized from a stand-in pool or missing sizing)")
    if pre_registration_digest != record.get("draw_hash"):
        problems.append("pre_registration_digest is not the record's draw hash")
    draw_digest = manifest.get("pre_registration_digest")
    if not draw_digest:
        problems.append("the draw has no pre_registration_digest, so it can't be tied to this plan")
    elif draw_digest != record.get("draw_hash"):
        problems.append("the draw was made under a different plan (its pre_registration_digest is not this record's draw hash)")
    if record.get("sample_seed") is not None and str(manifest.get("seed") or "") != str(record["sample_seed"]):
        problems.append("the sample's seed is not the record's sample_seed")
    frame = record.get("frame") if isinstance(record.get("frame"), dict) else {}
    if frame.get("start") is not None or frame.get("end") is not None:
        if (manifest.get("window_start"), manifest.get("window_end")) != (frame.get("start"), frame.get("end")):
            problems.append("the sample's window is not the record's frame")
    return problems


def _canonical_utc(value: str, label: str) -> str:
    return format_utc_timestamp(parse_utc_timestamp(value, label))


def _pinned_sample(
    sample_manifest: dict[str, Any] | None,
    sample_seed: str | None,
    frame_start: str | None,
    frame_end: str | None,
) -> tuple[str | None, dict[str, Any]]:
    """The seed and frame a plan record pins: the given values, which must agree with the sample manifest's when both are present."""
    manifest = sample_manifest or {}
    manifest_seed = str(manifest["seed"]) if manifest.get("seed") else None
    if sample_seed and manifest_seed and str(sample_seed) != manifest_seed:
        raise ValueError(f"refused: --sample-seed {sample_seed!r} differs from the sample manifest's seed {manifest_seed!r}")
    seed = str(sample_seed or manifest_seed) if (sample_seed or manifest_seed) else None
    if bool(frame_start) != bool(frame_end):
        raise ValueError("refused: the frame needs both a start and an end (--frame-start and --frame-end)")
    start, end = frame_start, frame_end
    for label, given, from_manifest in (("window start", frame_start, manifest.get("window_start")),
                                        ("window end", frame_end, manifest.get("window_end"))):
        if given and from_manifest and _canonical_utc(given, label) != _canonical_utc(from_manifest, label):
            raise ValueError(f"refused: the {label} {given} differs from the sample manifest's {from_manifest}")
    if not (start or end) and manifest.get("window_start") and manifest.get("window_end"):
        start, end = manifest["window_start"], manifest["window_end"]
    frame = {
        "field": DRAW_FRAME_FIELD,
        "requester_type": DRAW_REQUESTER_TYPE,
        "start": _canonical_utc(start, "window start") if start else None,
        "end": _canonical_utc(end, "window end") if end else None,
    }
    return seed, frame


PLAN_FRAME_WARNING = "plan record doesn't pin the sample's window: no frame start and end, so the population isn't fixed by the record"


def _plan_record(
    *,
    claim: str,
    margin: float,
    margin_rationale: str | None,
    effect: dict[str, Any],
    attempts: int,
    power: float,
    alpha: float,
    sizing_seed: int,
    sample_seed: str | None,
    frame: dict[str, Any],
    planned_tasks: int | None = None,
    detection_chance: float | None = None,
    detection_curve: dict[int, float] | None = None,
    from_stand_in_pool: bool = True,
    calibration_tasks: int = 0,
    mcp_replay_thresholds: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """A plan record with both hashes. Without sizing it is the pre-sizing record, whose draw hash the draw row stores."""
    schema = PLAN_RECORD_SCHEMA_V2 if mcp_replay_thresholds is not None else PLAN_RECORD_SCHEMA_V1
    record: dict[str, Any] = {
        "schema": schema,
        "measure": PLAN_MEASURE,
        "claim": claim,
        "margin": float(margin),
        "margin_rationale": (margin_rationale or "").strip(),
        "effect": effect,
        "attempts": attempts,
        "power": power,
        "alpha": alpha,
        "sizing_seed": sizing_seed,
        "sample_seed": sample_seed,
        "frame": frame,
        "checker_version": None,
        "judge_version": None,
        **({"mcp_replay_thresholds": dict(mcp_replay_thresholds)} if mcp_replay_thresholds is not None else {}),
        "planned_tasks": planned_tasks,
        "detection_chance": detection_chance,
        "detection_curve": [{"tasks": n, "chance": round(v, 4)} for n, v in sorted((detection_curve or {}).items())],
        "from_stand_in_pool": from_stand_in_pool,
        "calibration_tasks": calibration_tasks,
    }
    record["draw_hash"] = plan_draw_hash(record)
    record["launch_hash"] = plan_launch_hash(record)
    return record


def _estimate_pilot_stats(
    *,
    cal_counts: list[tuple[int, int]] | None,
    pool_mixture: PoolMixture | None,
    effect_shape: str,
    target_gain: float | None,
    c: float | None,
    sd: float,
    k: int,
    pilot_draws: int,
    seed: int,
) -> tuple[float, float, float, Any, dict[str, Any]]:
    rng = random.Random(seed)
    pilot_ps = [_sample_p(rng, cal_counts=cal_counts, pool_mixture=pool_mixture) for _ in range(pilot_draws)]
    q_fn, effect_meta = _make_q_sampler(
        effect_shape=effect_shape, target_gain=target_gain, c=c, sd=sd, pilot_ps=pilot_ps
    )
    sum_qp = 0.0
    sum_d = 0.0
    sum_d2 = 0.0
    inv_k = 1.0 / k
    for p in pilot_ps:
        q = q_fn(p, rng)
        sum_qp += q - p
        d = (_binom_draw(rng, k, q) - _binom_draw(rng, k, p)) * inv_k
        sum_d += d
        sum_d2 += d * d
    n_draws = len(pilot_ps)
    theta_w = sum_qp / n_draws
    mean_d = sum_d / n_draws
    var_d = max(0.0, (sum_d2 - n_draws * mean_d * mean_d) / max(1, n_draws - 1))
    sigma_d = math.sqrt(var_d)
    rho = theta_w / sigma_d if sigma_d > 0 else 0.0
    return theta_w, sigma_d, rho, q_fn, effect_meta


def plan_decide(
    *,
    calibration_counts: Sequence[int | tuple[int, int]] | None = None,
    pool_mixture: PoolMixture | None = None,
    sample_manifest: dict[str, Any] | None = None,
    target_gain: float | None = None,
    target_gain_per_task: float | None = None,
    effect_shape: str = "logit_uniform",
    c: float | None = None,
    sd: float = 0.0,
    power: float = 0.80,
    alpha: float = 0.05,
    margin: float | None = 0.10,
    margin_rationale: str | None = None,
    k: int = 5,
    k_c: int = 5,
    budget_trials_per_arm: int | None = None,
    anchors_specified: bool = True,
    suite_tuned_or_filtered: bool = False,
    invalid_trial_share: float = 0.0,
    allow_preview: bool = False,
    pilot_draws: int = DEFAULT_PILOT_DRAWS,
    B: int = DEFAULT_STAGE2_B,
    seed: int = 20261203,
    sample_seed: str | None = None,
    frame_start: str | None = None,
    frame_end: str | None = None,
) -> dict[str, Any]:
    """Plan a DECIDE (Value) suite per planner-spec-v1.1.md §2.1 & §4, and its plan record (see PLAN_RECORD_SCHEMA)."""
    warnings: list[str] = []

    # Mandatory refuse rules (§4).
    if margin is None or isinstance(margin, bool) or not (0.0 < margin < 1.0):
        raise ValueError("refused: margin is mandatory in (0, 1) — the gate never reports Better or Safe without it")
    if not anchors_specified:
        raise ValueError(
            "refused: DECIDE profile must set anchors: [] "
            "(omitting anchors applies the 2-of-5 stable-task rule to every task once baselines reach 15 clean attempts)"
        )
    if suite_tuned_or_filtered:
        raise ValueError("refused: DECIDE sizing is forbidden on a tuned or filtered suite (use DIAGNOSE instead)")
    if not (0.0 < power < 1.0) or not (0.0 < alpha < 0.5):
        raise ValueError("power must be in (0, 1) and alpha in (0, 0.5)")
    if k < 1:
        raise ValueError("k must be >= 1")
    sample_seed_eff, frame = _pinned_sample(sample_manifest, sample_seed, frame_start, frame_end)

    cal_norm: list[tuple[int, int]] | None = None
    preview_only = False
    if calibration_counts is not None:
        cal_norm = _normalize_calibration_counts(calibration_counts, k_c=k_c)
        if len(cal_norm) < 16:
            if not allow_preview:
                raise ValueError(
                    f"refused: DECIDE sizing requires at least 16 calibrated random tasks (got {len(cal_norm)}); "
                    "pass allow_preview=True for a labelled parametric preview only"
                )
            preview_only = True
            warnings.append(f"labelled parametric preview only: fewer than 16 calibrated tasks ({len(cal_norm)})")
        elif len(cal_norm) < 28:
            warnings.append(f"wide n interval: only {len(cal_norm)} calibrated tasks (recommend >= 28)")
        if not _check_sample_manifest(sample_manifest):
            if not allow_preview:
                raise ValueError(
                    "refused: DECIDE sizing requires E7 sample_manifest (seed, draw_count, selection_rule) proving random sampling"
                )
            preview_only = True
            warnings.append("labelled parametric preview only: missing E7 sample_manifest proving random sampling")
    elif pool_mixture is None:
        raise ValueError("refused: DECIDE sizing requires calibration_counts (or pool_mixture for tests/preview)")
    else:
        preview_only = True
        warnings.append(
            "labelled parametric preview only: sized from a named stand-in pool mixture, not real calibration counts"
        )

    if k != 5:
        warnings.append(f"k={k} (recommended k=5): at a fixed budget, more tasks beat more attempts")
    if invalid_trial_share > 0.10:
        warnings.append(f"invalid-trial share {invalid_trial_share:.1%} exceeds 10%: exclusion bias is not modelled")

    # Convert per-task target_gain to workload theta_W if caller gave target_gain_per_task (§4 rule 8).
    eff_shape = effect_shape
    eff_c = c
    if target_gain_per_task is not None and effect_shape == "logit_uniform" and target_gain is None:
        eff_shape = "additive_clipped"
        eff_c = target_gain_per_task

    theta_w, sigma_d, rho, q_fn, effect_meta = _estimate_pilot_stats(
        cal_counts=cal_norm,
        pool_mixture=pool_mixture,
        effect_shape=eff_shape,
        target_gain=target_gain,
        c=eff_c,
        sd=sd,
        k=k,
        pilot_draws=pilot_draws,
        seed=seed,
    )
    if rho <= 0.0:
        raise ValueError(f"non-positive effect-to-noise ratio rho={rho:.6f}; check target_gain and pool")
    if rho < 0.15:
        warnings.append(f"rho={rho:.3f} < 0.15: required n will exceed 300 tasks")

    z_sum = _norm_ppf(1.0 - alpha / 2.0) + _norm_ppf(power)
    n0 = math.ceil((z_sum / rho) ** 2)

    # Stage 2 (v1.1 change 1): check n0 first, extend to 2*n0 then 4*n0 if short; evaluate >=6 log-spaced grid with CRN.
    upper = max(n0, 6)
    p_at_upper = _eval_gate_at_grid(
        [upper], k=k, B=B, margin=margin, seed=seed + 101, cal_counts=cal_norm, pool_mixture=pool_mixture, q_fn=q_fn, mode="better"
    )[upper]
    reached = p_at_upper >= power
    if not reached:
        for mult in (2, 4):
            cand_upper = max(n0 * mult, upper + 1)
            p_ext = _eval_gate_at_grid(
                [cand_upper], k=k, B=B, margin=margin, seed=seed + 101, cal_counts=cal_norm, pool_mixture=pool_mixture, q_fn=q_fn, mode="better"
            )[cand_upper]
            upper = cand_upper
            p_at_upper = p_ext
            if p_ext >= power:
                reached = True
                break

    lo = max(2, math.ceil(upper / 3))
    grid = _build_log_grid(lo, upper, n_points=DEFAULT_GRID_POINTS, must_include=(n0,))
    curve = _eval_gate_at_grid(
        grid, k=k, B=B, margin=margin, seed=seed + 202, cal_counts=cal_norm, pool_mixture=pool_mixture, q_fn=q_fn, mode="better"
    )
    n_stage2 = _interpolate_log_n(curve, power) if reached else None
    ci_low, ci_high = _bootstrap_n_ci(curve, B=B, target_power=power, seed=seed + 303) if reached else (None, None)
    if not reached:
        warnings.append(f"target power {power:.2f} not reached by n={upper} (P(Better)={p_at_upper:.3f})")

    p_at_16 = curve[16] if 16 in curve else _eval_gate_at_grid(
        [16], k=k, B=B, margin=margin, seed=seed + 404, cal_counts=cal_norm, pool_mixture=pool_mixture, q_fn=q_fn, mode="better"
    )[16]

    budget_report: dict[str, Any] | None = None
    if budget_trials_per_arm is not None:
        n_budget = max(2, budget_trials_per_arm // k)
        p_at_budget = _eval_gate_at_grid(
            [n_budget], k=k, B=B, margin=margin, seed=seed + 505, cal_counts=cal_norm, pool_mixture=pool_mixture, q_fn=q_fn, mode="better"
        )[n_budget]
        budget_report = {
            "budget_trials_per_arm": budget_trials_per_arm,
            "n_at_budget": n_budget,
            "p_better_at_budget": round(p_at_budget, 4),
        }
        if n_stage2 is None or n_stage2 > n_budget:
            warnings.append(
                f"n={n_stage2 or f'>{upper}'} exceeds budget ({n_budget} tasks); achievable P(Better) at budget is {p_at_budget:.1%}"
            )
        if p_at_budget < 0.80:
            warnings.append(f"a Better here repeats with probability about {p_at_budget:.1%}")

    n_for_null = n_stage2 if n_stage2 is not None else upper
    n_min_tie = min_boundary_tie_attempts(margin, alpha=alpha)
    n_check_tie = budget_report["n_at_budget"] if budget_report is not None else n_for_null
    if n_check_tie * k < n_min_tie:
        warnings.append(
            f"n*k={n_check_tie * k} < {n_min_tie} (at margin {margin:g}): a perfectly unchanged run cannot read Safe"
        )
    null_false_better = _eval_gate_at_grid(
        [n_for_null], k=k, B=B, margin=margin, seed=seed + 606, cal_counts=cal_norm, pool_mixture=pool_mixture, q_fn=None, mode="better"
    )[n_for_null]

    if frame["start"] is None or frame["end"] is None:
        warnings.append(PLAN_FRAME_WARNING)
    # The chance at the planned size itself: the curve only has grid points, and the planned n is interpolated between them.
    chance_at_n = None if n_stage2 is None else _eval_gate_at_grid(
        [n_stage2], k=k, B=B, margin=margin, seed=seed + 707, cal_counts=cal_norm, pool_mixture=pool_mixture, q_fn=q_fn, mode="better"
    )[n_stage2]
    plan_record = _plan_record(
        claim="better",
        margin=margin,
        margin_rationale=margin_rationale,
        effect={"shape": eff_shape, "target_gain": target_gain, "target_gain_per_task": target_gain_per_task, "c": eff_c, "sd": sd},
        attempts=k,
        power=power,
        alpha=alpha,
        sizing_seed=seed,
        sample_seed=sample_seed_eff,
        frame=frame,
        planned_tasks=n_stage2,
        detection_chance=None if chance_at_n is None else round(chance_at_n, 4),
        detection_curve=curve,
        from_stand_in_pool=cal_norm is None,
        calibration_tasks=0 if cal_norm is None else len(cal_norm),
    )
    return {
        "job": "decide",
        "preview_only": preview_only,
        "reached": reached,
        "n_stage1_upper": n0,
        "n_stage1_label": "upper estimate (Stage 1)",
        "n": n_stage2,
        "n_ci_95": [ci_low, ci_high],
        "not_reached_by": None if reached else upper,
        "theta_w": round(theta_w, 6),
        "target_gain_per_task": target_gain_per_task if target_gain_per_task is not None else eff_c,
        "sigma_d": round(sigma_d, 6),
        "rho": round(rho, 6),
        "k": k,
        "p_better_at_16": round(p_at_16, 4),
        "null_false_better": round(null_false_better, 4),
        "curve": {str(n): round(v, 4) for n, v in sorted(curve.items())},
        "budget": budget_report,
        "per_run_trials": round(2 * n_for_null * k * 1.05, 1),
        "build_minutes_range": [n_for_null * BUILD_MINUTES_LOW, n_for_null * BUILD_MINUTES_HIGH],
        "build_opus_usd_est": round(n_for_null * BUILD_OPUS_USD_PER_TASK, 2),
        "effect_meta": effect_meta,
        "pre_registration_digest": plan_record["draw_hash"],
        "plan_record": plan_record,
        "warnings": warnings,
        "profile_fields": {
            "anchors": [],
            "margin": margin,
            **({"margin_rationale": margin_rationale.strip()} if margin_rationale and margin_rationale.strip() else {}),
            "target_gain": round(theta_w, 6),
            "power": power,
            "suite_role": "value",
            "pre_registration_digest": plan_record["draw_hash"],
            **({"plan_record": plan_record} if is_launchable(plan_record) else {}),
            **({"sample_manifest": sample_manifest} if sample_manifest else {}),
        },
    }


def _anchor_delta_at_p(p: float, d: float, k: int) -> float:
    import gate

    q = max(0.0, min(1.0, p - d))
    p_base_all_pass = p ** k
    # Match gate.stable_failures: anchor breaks when candidate fails >= gate.anchor_fail_threshold(k) trials
    # (i.e. candidate passes <= k - f_min trials).
    f_min = gate.anchor_fail_threshold(k)
    p_cand_break = 0.0
    for j in range(max(0, k - f_min + 1)):
        p_cand_break += math.comb(k, j) * (q ** j) * ((1.0 - q) ** (k - j))
    return p_base_all_pass * p_cand_break


def _integrate_beta_anchor(passes: int, total: int, d: float, k: int, steps: int = 400) -> float:
    a = passes + 0.5
    b = (total - passes) + 0.5
    log_norm = math.lgamma(a + b) - math.lgamma(a) - math.lgamma(b)
    h = 1.0 / steps
    acc = 0.0
    for i in range(steps):
        p = (i + 0.5) * h
        pdf = math.exp(log_norm + (a - 1.0) * math.log(p) + (b - 1.0) * math.log(1.0 - p))
        acc += pdf * _anchor_delta_at_p(p, d, k) * h
    return acc


def _integrate_uniform_conditioned_5_of_5(low: float, high: float, d: float, k: int, k_c: int = 5, steps: int = 500) -> float:
    if high == low:
        return _anchor_delta_at_p(low, d, k)
    h = (high - low) / steps
    num = 0.0
    den = 0.0
    for i in range(steps):
        p = low + (i + 0.5) * h
        w = p ** k_c
        num += w * _anchor_delta_at_p(p, d, k) * h
        den += w * h
    return num / den if den > 0 else 0.0


def plan_guard(
    *,
    drop: float = 0.15,
    detect: float = 0.80,
    max_false_alarm: float = 0.05,
    k: int = 5,
    k_c: int = 5,
    anchor_records: Sequence[tuple[int, int]] | None = None,
    pool_mixture: PoolMixture | None = None,
    only_5_of_5_calibration: bool = False,
    margin: float = 0.10,
    margin_rationale: str = "Pre-registered guard non-inferiority margin.",
    anchors: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Plan a GUARD suite per planner-spec-v1.1.md §2.2 (exact closed form, never silently cuts a)."""
    if not (0.0 < drop < 1.0) or not (0.0 < detect < 1.0) or not (0.0 < max_false_alarm < 1.0):
        raise ValueError("drop, detect, and max_false_alarm must be in (0, 1)")
    if k < 2:
        raise ValueError("GUARD requires k >= 2 (stable-task bar is >= 2 failures)")
    if isinstance(margin, bool) or not isinstance(margin, (int, float)) or not math.isfinite(margin) or not (0.0 < margin < 1.0):
        raise ValueError("refused: margin must be in (0, 1)")
    if not isinstance(margin_rationale, str) or not margin_rationale.strip() or len(margin_rationale.strip()) > 300:
        raise ValueError("refused: margin_rationale must be a non-empty string (<= 300 chars)")

    warnings: list[str] = []
    preview_only = anchor_records is None and pool_mixture is not None
    if preview_only:
        warnings.append(
            "labelled parametric preview only: sized from a named stand-in pool mixture, not real anchor calibration records"
        )
    if k != 5:
        warnings.append(f"k={k} (recommended k=5)")

    def _guard_profile_fields(mode: str, digest: str) -> dict[str, Any]:
        fields: dict[str, Any] = {
            "margin": float(margin),
            "margin_rationale": margin_rationale.strip(),
            "suite_role": "guard",
            "pre_registration_digest": digest,
        }
        if anchors is not None:
            fields["anchors"] = list(anchors)
        return fields

    if anchor_records is not None:
        norm = _normalize_calibration_counts(anchor_records, k_c=k_c)
        if any(n < NO_ANCHOR_STABLE_MIN for _, n in norm):
            warnings.append(f"anchor with fewer than {NO_ANCHOR_STABLE_MIN} clean trials: false alarm is bounded loosely")
        per_d = {}
        for d_val in (0.05, 0.10, 0.15, drop):
            prod_miss = 1.0
            for passes, total in norm:
                prod_miss *= 1.0 - _integrate_beta_anchor(passes, total, d_val, k)
            per_d[round(d_val, 4)] = round(1.0 - prod_miss, 4)
        prod_ok = 1.0
        for passes, total in norm:
            prod_ok *= 1.0 - _integrate_beta_anchor(passes, total, 0.0, k)
        fa = 1.0 - prod_ok
        if fa > max_false_alarm:
            warnings.append(
                f"trade-off: false alarm {fa:.1%} exceeds max_false_alarm {max_false_alarm:.1%} for {len(norm)} anchors"
            )
        pre_reg_digest = canonical_pre_registration_digest({
            "job": "guard",
            "mode": "per_anchor_records",
            "drop": drop,
            "detect": detect,
            "max_false_alarm": max_false_alarm,
            "k": k,
            "margin": float(margin),
            "anchor_count": len(norm),
        })
        return {
            "job": "guard",
            "mode": "per_anchor_records",
            "a": len(norm),
            "k": k,
            "drop": drop,
            "detect_target": detect,
            "detection_at_drop": per_d[round(drop, 4)],
            "detection_by_drop": {f"{dv:.2f}": per_d[dv] for dv in (0.05, 0.10, 0.15)},
            "false_alarm": round(fa, 4),
            "max_false_alarm": max_false_alarm,
            "pre_registration_digest": pre_reg_digest,
            "warnings": warnings,
            "profile_fields": _guard_profile_fields("per_anchor_records", pre_reg_digest),
        }

    # Identically distributed anchors: pool ceiling conditioned on 5/5 or Beta(5.5, 0.5).
    if pool_mixture is not None:
        ceil_comp = pool_mixture.ceiling_component()

        def delta_bar(dv: float) -> float:
            return _integrate_uniform_conditioned_5_of_5(ceil_comp.low, ceil_comp.high, dv, k, k_c=k_c)

        if only_5_of_5_calibration:
            warnings.append(f"anchors have only {k_c}/{k_c} calibration (< {NO_ANCHOR_STABLE_MIN} clean trials): false alarm bounded loosely")
    else:
        def delta_bar(dv: float) -> float:
            return _integrate_beta_anchor(k_c, k_c, dv, k)

        warnings.append(f"anchors have only {k_c}/{k_c} calibration (< {NO_ANCHOR_STABLE_MIN} clean trials): using Beta({k_c + 0.5}, 0.5)")

    d_prob = delta_bar(drop)
    eps_prob = delta_bar(0.0)
    if d_prob <= 0.0:
        raise ValueError(f"anchor detection probability at drop={drop} is 0; cannot size guard")
    a = 1 if d_prob >= 1.0 else math.ceil(math.log(1.0 - detect) / math.log(1.0 - d_prob))
    fa_at_a = 1.0 - (1.0 - eps_prob) ** a
    det_at_a = 1.0 - (1.0 - d_prob) ** a
    det_by_drop = {f"{dv:.2f}": round(1.0 - (1.0 - delta_bar(dv)) ** a, 4) for dv in (0.05, 0.10, 0.15)}
    if fa_at_a > max_false_alarm:
        warnings.append(
            f"trade-off: false alarm at a={a} is {fa_at_a:.1%} (> max_false_alarm {max_false_alarm:.1%}); not cutting a silently"
        )
    pre_reg_digest = canonical_pre_registration_digest({
        "job": "guard",
        "mode": "identical_anchors",
        "drop": drop,
        "detect": detect,
        "max_false_alarm": max_false_alarm,
        "k": k,
        "margin": float(margin),
        "a": a,
    })
    return {
        "job": "guard",
        "mode": "identical_anchors",
        "a": a,
        "k": k,
        "drop": drop,
        "detect_target": detect,
        "delta_bar": round(d_prob, 6),
        "eps_bar": round(eps_prob, 6),
        "detection_at_a": round(det_at_a, 4),
        "detection_by_drop": det_by_drop,
        "false_alarm_at_a": round(fa_at_a, 4),
        "max_false_alarm": max_false_alarm,
        "per_run_trials": round(2 * a * k * 1.05, 1),
        "pre_registration_digest": pre_reg_digest,
        "warnings": warnings,
        "profile_fields": _guard_profile_fields("identical_anchors", pre_reg_digest),
    }


def plan_safe(
    *,
    margin: float,
    margin_rationale: str,
    calibration_counts: Sequence[int | tuple[int, int]] | None = None,
    pool_mixture: PoolMixture | None = None,
    sample_manifest: dict[str, Any] | None = None,
    power: float = 0.80,
    alpha: float = 0.05,
    k: int = 5,
    k_c: int = 5,
    eval_at_n: int | None = None,
    pilot_draws: int = DEFAULT_PILOT_DRAWS,
    B: int = DEFAULT_STAGE2_B,
    seed: int = 20261203,
    sample_seed: str | None = None,
    frame_start: str | None = None,
    frame_end: str | None = None,
) -> dict[str, Any]:
    """Plan a SAFE suite per planner-spec-v1.1.md §2.3 (Stage 2 uses full installed gate.ladder), and its plan record (claim `safe`)."""
    if margin is None or isinstance(margin, bool) or not (0.0 < margin < 1.0):
        raise ValueError("refused: margin must be in (0, 1)")
    if not isinstance(margin_rationale, str) or not margin_rationale.strip():
        raise ValueError("refused: SAFE requires a non-empty margin_rationale")
    if not (0.0 < power < 1.0) or not (0.0 < alpha < 0.5):
        raise ValueError("power must be in (0, 1) and alpha in (0, 0.5)")

    cal_norm = _normalize_calibration_counts(calibration_counts, k_c=k_c) if calibration_counts is not None else None
    if cal_norm is None and pool_mixture is None:
        raise ValueError("SAFE requires calibration_counts or pool_mixture")

    warnings: list[str] = []
    preview_only = cal_norm is None
    if preview_only:
        warnings.append(
            "labelled parametric preview only: sized from a named stand-in pool mixture, not real calibration counts"
        )
    if k != 5:
        warnings.append(f"k={k} (recommended k=5)")

    sample_seed_eff, frame = _pinned_sample(sample_manifest, sample_seed, frame_start, frame_end)
    if frame["start"] is None or frame["end"] is None:
        warnings.append(PLAN_FRAME_WARNING)
    safe_effect: dict[str, Any] = {"shape": None, "target_gain": None, "target_gain_per_task": None, "c": None, "sd": None}
    draw_hash = _plan_record(
        claim="safe", margin=margin, margin_rationale=margin_rationale, effect=safe_effect, attempts=k, power=power, alpha=alpha,
        sizing_seed=seed, sample_seed=sample_seed_eff, frame=frame,
    )["draw_hash"]
    # A SAFE value suite has no target gain (the claim is no drop past the margin), so the profile carries none.
    safe_profile_fields: dict[str, Any] = {
        "anchors": [],
        "margin": float(margin),
        "margin_rationale": margin_rationale.strip(),
        "power": power,
        "suite_role": "value",
        "pre_registration_digest": draw_hash,
        **({"sample_manifest": sample_manifest} if sample_manifest else {}),
    }

    rng = random.Random(seed)
    e_2p1mp = sum(2.0 * p * (1.0 - p) for p in (_sample_p(rng, cal_counts=cal_norm, pool_mixture=pool_mixture) for _ in range(pilot_draws))) / pilot_draws
    z_sum = _norm_ppf(1.0 - alpha / 2.0) + _norm_ppf(power)
    nk_stage1 = math.ceil((z_sum ** 2) * e_2p1mp / (margin ** 2))
    n_stage1 = max(2, math.ceil(nk_stage1 / k))

    n_min_tie = min_boundary_tie_attempts(margin, alpha=alpha)
    if eval_at_n is not None:
        if eval_at_n * k < n_min_tie:
            warnings.append(
                f"n*k={eval_at_n * k} < {n_min_tie} (at margin {margin:g}): a perfectly unchanged run cannot read Safe"
            )
        p_safe = _eval_gate_at_grid(
            [eval_at_n], k=k, B=B, margin=margin, seed=seed + 707, cal_counts=cal_norm, pool_mixture=pool_mixture, q_fn=None, mode="safe"
        )[eval_at_n]
        return {
            "job": "safe",
            "preview_only": preview_only,
            "n_evaluated": eval_at_n,
            "k": k,
            "margin": margin,
            "margin_rationale": margin_rationale.strip(),
            "e_2p1mp": round(e_2p1mp, 6),
            "nk_stage1": nk_stage1,
            "n_stage1": n_stage1,
            "p_safe_or_better": round(p_safe, 4),
            "pre_registration_digest": draw_hash,
            "warnings": warnings,
            "profile_fields": safe_profile_fields,
        }

    # Stage 2 via full gate.ladder grid sweep (v1.1 change 2).
    upper = max(n_stage1, 8)
    p_at_upper = _eval_gate_at_grid(
        [upper], k=k, B=B, margin=margin, seed=seed + 707, cal_counts=cal_norm, pool_mixture=pool_mixture, q_fn=None, mode="safe"
    )[upper]
    reached = p_at_upper >= power
    if not reached:
        for mult in (2, 4):
            cand_upper = max(n_stage1 * mult, upper + 1)
            p_ext = _eval_gate_at_grid(
                [cand_upper], k=k, B=B, margin=margin, seed=seed + 707, cal_counts=cal_norm, pool_mixture=pool_mixture, q_fn=None, mode="safe"
            )[cand_upper]
            upper = cand_upper
            p_at_upper = p_ext
            if p_ext >= power:
                reached = True
                break

    lo = max(2, math.ceil(upper / 3))
    grid = _build_log_grid(lo, upper, n_points=DEFAULT_GRID_POINTS, must_include=(n_stage1,))
    curve = _eval_gate_at_grid(
        grid, k=k, B=B, margin=margin, seed=seed + 808, cal_counts=cal_norm, pool_mixture=pool_mixture, q_fn=None, mode="safe"
    )
    n_stage2 = _interpolate_log_n(curve, power) if reached else None
    ci_low, ci_high = _bootstrap_n_ci(curve, B=B, target_power=power, seed=seed + 909) if reached else (None, None)
    if n_stage2 is not None and n_stage2 <= 10:
        warnings.append(f"small n={n_stage2}: t-quantile inflates required attempts per arm vs large-n formula")
    if n_stage2 is not None and n_stage2 * k < n_min_tie:
        warnings.append(
            f"n*k={n_stage2 * k} < {n_min_tie} (at margin {margin:g}): a perfectly unchanged run cannot read Safe"
        )
    chance_at_n = None if n_stage2 is None else _eval_gate_at_grid(
        [n_stage2], k=k, B=B, margin=margin, seed=seed + 1010, cal_counts=cal_norm, pool_mixture=pool_mixture, q_fn=None, mode="safe"
    )[n_stage2]
    plan_record = _plan_record(
        claim="safe", margin=margin, margin_rationale=margin_rationale, effect=safe_effect, attempts=k, power=power, alpha=alpha,
        sizing_seed=seed, sample_seed=sample_seed_eff, frame=frame, planned_tasks=n_stage2,
        detection_chance=None if chance_at_n is None else round(chance_at_n, 4), detection_curve=curve,
        from_stand_in_pool=cal_norm is None, calibration_tasks=0 if cal_norm is None else len(cal_norm),
    )
    return {
        "job": "safe",
        "preview_only": preview_only,
        "reached": reached,
        "n_stage1": n_stage1,
        "nk_stage1": nk_stage1,
        "n": n_stage2,
        "n_ci_95": [ci_low, ci_high],
        "k": k,
        "margin": margin,
        "margin_rationale": margin_rationale.strip(),
        "e_2p1mp": round(e_2p1mp, 6),
        "curve": {str(n): round(v, 4) for n, v in sorted(curve.items())},
        "per_run_trials": round(2 * (n_stage2 or upper) * k * 1.05, 1),
        "pre_registration_digest": draw_hash,
        "plan_record": plan_record,
        "warnings": warnings,
        "profile_fields": {
            **safe_profile_fields,
            **({"plan_record": plan_record} if is_launchable(plan_record) else {}),
        },
    }


def plan_diagnose(
    *,
    n: int = 16,
    k: int = 5,
    margin: float = 0.10,
    margin_rationale: str = "Diagnostic suite margin; never used for go/no-go value decisions.",
    anchors_specified: bool = True,
) -> dict[str, Any]:
    """Size a DIAGNOSE (tuned/targeted) suite: never sized for a value decision."""
    if not anchors_specified:
        raise ValueError(
            "refused: DIAGNOSE profile must set anchors: [] so the 2-of-5 stable-task rule is not applied to every task"
        )
    if margin is None or isinstance(margin, bool) or not (0.0 < margin < 1.0):
        raise ValueError("refused: margin must be in (0, 1)")
    if not margin_rationale or not margin_rationale.strip():
        raise ValueError("refused: margin_rationale must be non-empty")
    return {
        "job": "diagnose",
        "n": max(2, int(n)),
        "k": int(k),
        "per_run_trials": round(2 * max(2, int(n)) * int(k) * 1.05, 1),
        "note": "Diagnostic only — never sized for a value decision and excluded from the Value page.",
        "profile_fields": {
            "anchors": [],
            "margin": margin,
            "margin_rationale": margin_rationale.strip(),
            "suite_role": "diagnostic",
        },
    }


def write_profile_yaml(profile_fields: dict[str, Any], path: Path) -> dict[str, Any]:
    """Write a planner profile to plain YAML (quoting strings via `draft_change.dump_plain_yaml`) and validate with gate.load_profile."""
    import gate
    from cap_harbor import plain_yaml
    from cap_harbor.draft_change import dump_plain_yaml

    if "margin" not in profile_fields or profile_fields["margin"] is None:
        raise ValueError("refused: cannot write a profile without margin")
    if profile_fields.get("suite_role") == "value" and not _check_sample_manifest(profile_fields.get("sample_manifest")):
        raise ValueError(
            "refused: cannot write a suite_role=value profile without a seeded sample_manifest "
            "(run cap-session-review --mode value_sample / value_export first and pass --sample-manifest)"
        )
    rendered = dump_plain_yaml(profile_fields)
    if probs := plain_yaml.problems(rendered):
        raise ValueError(f"rendered profile is not plain YAML: {'; '.join(probs)}")
    path.write_text(rendered, encoding="utf-8")
    return gate.load_profile(path)


def _load_plain_data_file(path: Path, label: str) -> Any:
    """Load a non-symlink JSON or plain-YAML file (fail-closed on non-plain YAML)."""
    import yaml
    from cap_harbor import plain_yaml

    p = Path(path)
    if p.is_symlink() or not p.is_file():
        raise ValueError(f"{label} file not found or is a symlink: {p}")
    raw = p.read_text(encoding="utf-8")
    if p.suffix.lower() == ".json":
        try:
            return json.loads(raw)
        except ValueError as exc:
            raise ValueError(f"{label} is not valid JSON: {exc}") from exc
    if probs := plain_yaml.problems(raw):
        raise ValueError(f"{label} is not plain YAML: {'; '.join(probs)}")
    try:
        return yaml.safe_load(raw)
    except yaml.YAMLError as exc:
        raise ValueError(f"{label} is not valid YAML: {exc}") from exc


def load_calibration_counts_file(path: Path, *, default_k_c: int = 5) -> tuple[list[tuple[int, int]], int]:
    """Load and validate calibration counts from a JSON or plain-YAML file.

    Accepts either:
    - a list of integer pass counts `[5, 4, 3, ...]` (using `default_k_c`) or `[passes, total]` pairs `[[5, 5], [3, 5], ...]`;
    - a mapping `{"counts": [...], "k_c": 5}` (optional `k_c`).
    """
    if isinstance(default_k_c, bool) or not isinstance(default_k_c, int) or default_k_c <= 0:
        raise ValueError(f"k_c must be a positive integer, got {default_k_c!r}")
    doc = _load_plain_data_file(path, "calibration_counts")
    k_c = default_k_c
    if isinstance(doc, dict):
        unknown = sorted(set(doc) - {"counts", "k_c"})
        if unknown:
            raise ValueError(f"calibration_counts mapping has unknown key(s): {', '.join(unknown)}")
        if "counts" not in doc:
            raise ValueError("calibration_counts mapping must contain 'counts'")
        if "k_c" in doc:
            raw_kc = doc["k_c"]
            if isinstance(raw_kc, bool) or not isinstance(raw_kc, int) or raw_kc <= 0:
                raise ValueError(f"calibration_counts.k_c must be a positive integer, got {raw_kc!r}")
            k_c = raw_kc
        raw_counts = doc["counts"]
    else:
        raw_counts = doc

    if not isinstance(raw_counts, list) or not raw_counts:
        raise ValueError("calibration_counts must be a non-empty list")

    parsed: list[tuple[int, int]] = []
    for idx, item in enumerate(raw_counts):
        if isinstance(item, bool):
            raise ValueError(f"calibration_counts[{idx}] must be an int or [passes, total] pair, got bool")
        if isinstance(item, int):
            x, n = item, k_c
        elif isinstance(item, (list, tuple)) and len(item) == 2:
            if isinstance(item[0], bool) or isinstance(item[1], bool) or not isinstance(item[0], int) or not isinstance(item[1], int):
                raise ValueError(f"calibration_counts[{idx}] pair must contain integers, got {item!r}")
            x, n = item[0], item[1]
        else:
            raise ValueError(f"calibration_counts[{idx}] must be an int or [passes, total] pair, got {item!r}")
        if n <= 0 or not (0 <= x <= n):
            raise ValueError(f"invalid calibration_counts[{idx}] ({x}, {n}): require 0 <= passes <= total and total > 0")
        parsed.append((x, n))
    return parsed, k_c


def load_sample_manifest_file(path: Path) -> dict[str, Any]:
    """Load a validated E7 `sample_manifest` from a JSON or plain-YAML file (or `ranked_manifest.json`)."""
    doc = _load_plain_data_file(path, "sample_manifest")
    if not isinstance(doc, dict):
        raise ValueError("sample_manifest file must contain a mapping")
    manifest = doc.get("sample_manifest") if isinstance(doc.get("sample_manifest"), dict) else doc
    if not _check_sample_manifest(manifest):
        raise ValueError(
            "invalid sample_manifest: requires non-empty string 'seed', positive int 'draw_count', and non-empty string 'selection_rule'"
        )
    return dict(manifest)


def calibration_counts_from_rows(
    rows: Sequence[Any],
    *,
    run_id: str,
    suite_name: str,
    code_dir: str | None,
    hacked: frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """One calibration run's (passed, trials) per task, counted as gate.py's judge counts it: a trial without a valid reward isn't
    counted (an agent failure is, as a failure), a fallback trial isn't, a hacked trial is a failure, and the suite's canary tasks are
    left out. rows are harbor_trials rows of run_id, read by attribute."""
    import gate
    from cap_harbor.draft_change import RUN_ID_RE

    if not isinstance(run_id, str) or not RUN_ID_RE.fullmatch(run_id):
        raise ValueError(f"invalid run_id {run_id!r}: expected job-<id>")
    if not rows:
        raise ValueError(f"no trials for run {run_id} in harbor_trial_usage: check the run ID")
    if any(not hasattr(r, "destination_models") for r in rows):
        raise ValueError(
            "calibration rows must come from cap_evals.harbor_trial_usage "
            "(missing destination_models column; pass the usage view so fallback trials are excluded)"
        )
    suites = sorted({str(r.suite) for r in rows})
    suite_path = Path(suites[0]) if len(suites) == 1 else None
    if suite_path is None or suite_path.name != f"{suite_name}.yaml" or suite_path.parent.name != "suites":
        raise ValueError(f"run {run_id} ran {suites}, not suites/{suite_name}.yaml: calibrate the value suite's own run")

    primary = gate.primary_models(rows)

    def fell_back(r: Any) -> bool:
        dests = getattr(r, "destination_models", None)
        return bool(dests) and (len(dests) > 1 or dests[0] != primary.get(r.run_id))

    kept = [r for r in rows if ((r.reward_valid and r.reward is not None) or gate.agent_failed(r)) and not fell_back(r)]
    per_task = gate.per_task(kept, frozenset(hacked))
    _, profile = gate.suite_profile(code_dir, suites[0])
    canaries = gate.canaries_of(profile, per_task)
    judged = {t: v for t, v in per_task.items() if t not in canaries}
    return {
        "run_id": run_id,
        "suite": suites[0],
        "trials": len(rows),
        "counted_trials": len(kept),
        "excluded_trials": len(rows) - len(kept),
        "hacked_trials": sum(1 for r in kept if r.trial_id in hacked),
        "canary_tasks": sorted(canaries & set(per_task)),
        "tasks": len(judged),
        "counts": [(judged[t][0], judged[t][1]) for t in sorted(judged)],
    }


def _spark_and_functions() -> tuple[Any, Any]:
    from pyspark.sql import SparkSession
    from pyspark.sql import functions as F

    return SparkSession.builder.getOrCreate(), F


def calibration_counts_from_run(
    spark: Any,
    F: Any,
    *,
    run_id: str,
    suite_name: str,
    trials_table: str,
    integrity_table: str,
    review_dataset: str,
    code_dir: str | None,
) -> dict[str, Any]:
    """calibration_counts_from_rows for run_id's rows in trials_table, with the hacks gate.py counts: the scanner's uncleared hacks
    (integrity_table) and the reviewers' hacks (review_dataset). Reads only; writes no table."""
    import gate

    rows = spark.table(trials_table).where(F.col("run_id") == run_id).collect()
    reviewer_hacks, cleared = gate.review_verdicts(spark, F, review_dataset)
    scanned = gate.hacked_trials(spark, F, integrity_table, [run_id], cleared)
    return calibration_counts_from_rows(
        rows, run_id=run_id, suite_name=suite_name, code_dir=code_dir, hacked=frozenset(scanned) | reviewer_hacks,
    )


def _optional_float(raw: str) -> float | None:
    """Argparse type for optional float Job parameters: empty or whitespace becomes None."""
    text = str(raw).strip()
    return None if not text else float(text)


def _optional_int(raw: str) -> int | None:
    """Argparse type for optional int Job parameters: empty or whitespace becomes None."""
    text = str(raw).strip()
    return None if not text else int(text)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Plan DECIDE, GUARD, SAFE, or DIAGNOSE eval suite sizing (E6).")
    p.add_argument("--job", choices=("decide", "guard", "safe", "diagnose"), required=True)
    p.add_argument("--pool", choices=sorted(NAMED_POOLS), default="WL93")
    p.add_argument(
        "--calibration-counts",
        default="",
        help="Path to JSON or plain-YAML file of real pilot pass counts (overrides --pool)",
    )
    p.add_argument("--k-c", type=int, default=5, help="Attempts per task for bare integer calibration counts (default: 5)")
    p.add_argument(
        "--sample-manifest",
        default="",
        help="Path to JSON or plain-YAML E7 sample_manifest (or ranked_manifest.json) required for suite_role=value profiles",
    )
    p.add_argument("--allow-preview", action="store_true", help="Allow labelled parametric preview with <16 calibrated tasks or no manifest")
    p.add_argument("--sample-seed", default="", help="Seed the value draw will use (pre-registered; must equal the manifest's seed when both are given)")
    p.add_argument("--frame-start", default="", help="UTC ISO-8601 window start the draw frames on (pre-registered; default: the manifest's window_start)")
    p.add_argument("--frame-end", default="", help="UTC ISO-8601 window end, exclusive (pre-registered; default: the manifest's window_end)")
    p.add_argument("--target-gain", type=_optional_float, default=None)
    p.add_argument("--effect-shape", choices=("logit_uniform", "additive_clipped"), default="logit_uniform")
    p.add_argument("--c", type=_optional_float, default=None)
    p.add_argument("--sd", type=float, default=0.0)
    p.add_argument("--power", type=float, default=0.80)
    p.add_argument("--alpha", type=float, default=0.05)
    p.add_argument("--margin", type=float, default=0.10)
    p.add_argument("--margin-rationale", default="",
                   help="The margin's rationale (default for a stand-in or local plan: 'Pre-registered non-inferiority margin.'; required with --run-id)")
    p.add_argument("--drop", type=float, default=0.15)
    p.add_argument("--detect", type=float, default=0.80)
    p.add_argument("--max-false-alarm", type=float, default=0.05)
    p.add_argument("--k", type=int, default=5)
    p.add_argument("--budget-trials-per-arm", type=_optional_int, default=None)
    p.add_argument("--seed", type=int, default=20261203)
    p.add_argument("--write-profile", default="")
    p.add_argument("--run-id", default="",
                   help="A calibration run (job-<id>): size DECIDE from its per-task pass counts in --trials-table, not a stand-in pool")
    p.add_argument("--trials-table", default="", help="cap_evals.harbor_trial_usage (with --run-id; carries destination_models for fallback exclusion)")
    p.add_argument("--integrity-table", default="", help="cap_evals.harbor_integrity (with --run-id)")
    p.add_argument("--review-dataset", default="", help="cap_evals.integrity_review (with --run-id)")
    p.add_argument("--code-dir", default="", help="evals/harbor, for the suite profile's canaries (with --run-id)")
    p.add_argument("--suite-name", default="", help="The value suite the calibration run ran (suites/<name>.yaml)")
    p.add_argument("--volume-root", default="", help="benchmark_sessions volume: --sample-manifest and --out must sit under it")
    p.add_argument("--out", default="", help="Write the plan JSON to this new file under --volume-root (with --run-id)")
    return p


def main(argv: list[str] | None = None) -> None:
    from cap_harbor.draft_change import _check_contained

    p = build_parser()
    a = p.parse_args(argv)
    if not a.run_id and not a.margin_rationale.strip():
        a.margin_rationale = "Pre-registered non-inferiority margin."
    cal_counts: list[tuple[int, int]] | None = None
    cal_k_c = a.k_c
    calibration: dict[str, Any] | None = None
    if a.run_id:
        if a.job != "decide":
            p.error("--run-id sizes a DECIDE suite only")
        if a.calibration_counts:
            p.error("--run-id and --calibration-counts are two sources of the same counts: pass one")
        required = {
            "--trials-table": a.trials_table, "--integrity-table": a.integrity_table, "--review-dataset": a.review_dataset,
            "--code-dir": a.code_dir, "--suite-name": a.suite_name, "--volume-root": a.volume_root,
            "--sample-manifest": a.sample_manifest, "--margin-rationale": a.margin_rationale.strip(),
        }
        if missing := [flag for flag, value in required.items() if not value]:
            p.error(f"--run-id needs {', '.join(missing)}")
        if a.target_gain is None:
            p.error("--run-id needs --target-gain")
        spark, F = _spark_and_functions()
        calibration = calibration_counts_from_run(
            spark, F, run_id=a.run_id, suite_name=a.suite_name, trials_table=a.trials_table,
            integrity_table=a.integrity_table, review_dataset=a.review_dataset, code_dir=a.code_dir,
        )
        cal_counts = list(calibration["counts"])
    elif a.out:
        p.error("--out needs --run-id: a stand-in plan is preview_only, and adopt refuses it")
    elif a.calibration_counts:
        cal_counts, cal_k_c = load_calibration_counts_file(Path(a.calibration_counts), default_k_c=a.k_c)
    if a.sample_manifest and a.volume_root:
        _check_contained(Path(a.volume_root), Path(a.sample_manifest), "sample_manifest")
    sample_manifest = load_sample_manifest_file(Path(a.sample_manifest)) if a.sample_manifest else None
    pool = None if cal_counts is not None else NAMED_POOLS[a.pool]

    if a.job == "decide":
        out = plan_decide(
            calibration_counts=cal_counts,
            pool_mixture=pool,
            sample_manifest=sample_manifest,
            target_gain=a.target_gain,
            effect_shape=a.effect_shape,
            c=a.c,
            sd=a.sd,
            power=a.power,
            alpha=a.alpha,
            margin=a.margin,
            margin_rationale=a.margin_rationale,
            k=a.k,
            k_c=cal_k_c,
            budget_trials_per_arm=a.budget_trials_per_arm,
            allow_preview=a.allow_preview,
            pilot_draws=DEFAULT_PILOT_DRAWS,
            B=DEFAULT_STAGE2_B,
            seed=a.seed,
            sample_seed=a.sample_seed or None,
            frame_start=a.frame_start or None,
            frame_end=a.frame_end or None,
        )
    elif a.job == "guard":
        out = plan_guard(
            drop=a.drop,
            detect=a.detect,
            max_false_alarm=a.max_false_alarm,
            k=a.k,
            k_c=cal_k_c,
            anchor_records=cal_counts,
            pool_mixture=pool,
            margin=a.margin,
            margin_rationale=a.margin_rationale,
        )
    elif a.job == "safe":
        out = plan_safe(
            margin=a.margin,
            margin_rationale=a.margin_rationale,
            calibration_counts=cal_counts,
            pool_mixture=pool,
            sample_manifest=sample_manifest,
            power=a.power,
            alpha=a.alpha,
            k=a.k,
            k_c=cal_k_c,
            pilot_draws=DEFAULT_PILOT_DRAWS,
            B=DEFAULT_STAGE2_B,
            seed=a.seed,
            sample_seed=a.sample_seed or None,
            frame_start=a.frame_start or None,
            frame_end=a.frame_end or None,
        )
    else:
        out = plan_diagnose(k=a.k, margin=a.margin, margin_rationale=a.margin_rationale)
    if calibration is not None:
        out["calibration"] = calibration
    if a.suite_name:
        out["suite_name"] = a.suite_name
    if a.write_profile:
        if "profile_fields" not in out:
            raise ValueError(f"internal error: job {a.job!r} returned no profile_fields for --write-profile")
        write_profile_yaml(out["profile_fields"], Path(a.write_profile))
    rendered = json.dumps(out, indent=2, sort_keys=True)
    if a.out:
        dest = _check_contained(Path(a.volume_root), Path(a.out), "out")
        if dest.exists():
            raise FileExistsError(f"plan already written: {dest} (choose a new path)")
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(rendered + "\n", encoding="utf-8")
    print(rendered)


if __name__ == "__main__":
    main()
