"""Pre-run cost and wall-clock preview for Harbor eval runs (S1c).

Pure functions over historical harbor_trial_usage rows passed by the caller (this module never queries SQL or the network) and the
validated prices.yaml map from gate.load_prices() / gate.trial_cost().

Rules:
- "unknown" outranks any number, always with a reason (too few matching historical trials, ambiguous destination model, or an unpriced
  destination model). Never $0, never a hard-coded default cost.
- Cost reports two numbers an admin can read: median (p50) and p75 across valid, single-destination, non-fallback historical trials.
- Multi-arm runs preview each arm from its own model's history and size wall-clock duration from the slowest arm (flagging timeout_risk
  above 80% of timeout_seconds).

CLI (offline / --from-json only; SQL readers live in S5/S6 callers):
    python3 evals/harbor/cap_harbor/cost_preview.py --from-json history.json --suite ../kit-tests/suites/cap-kit.yaml \
        --attempts 3 --model anthropic/<cat>.cap_gateway.coding_default --prices envs/dev/prices.yaml --code-dir evals/harbor \
        --n-concurrent 8
"""

from __future__ import annotations

import argparse
import json
import math
import statistics
import sys
from collections import Counter
from collections.abc import Iterable
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_MIN_TRIALS = 3
DEFAULT_TIMEOUT_SECONDS = 7200
TIMEOUT_RISK_FRACTION = 0.80
RATE_LIMIT_RISK_FRACTION = 0.80
DEFAULT_BURST_FACTOR = 1.5
ASYMMETRIC_THROTTLE_SPREAD = 0.25
ASYMMETRIC_THROTTLE_MIN_PEAK_UTIL = 0.50


def _gate():
    """Import sibling gate.py (reusing load_prices, resolve_prices_path, and trial_cost without duplicating pricing math)."""
    harbor_dir = str(Path(__file__).resolve().parents[1])
    if harbor_dir not in sys.path:
        sys.path.insert(0, harbor_dir)
    import gate

    return gate


def _positive_int(value: int, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"{name} must be a positive integer, got {value!r}")
    return value


def _finite_number(value, *, non_negative: bool = False) -> bool:
    return (
        not isinstance(value, bool)
        and isinstance(value, (int, float))
        and math.isfinite(value)
        and (not non_negative or value >= 0)
    )


def _percentile(sorted_values: list[float], pct: int) -> float:
    """Nearest-rank percentile matching gate.trial_summary (e.g. pct=75 for p75)."""
    return sorted_values[max(0, -(-pct * len(sorted_values) // 100) - 1)]


def _parse_dt(value) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str) and value.strip():
        try:
            dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            return None
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    return None


def _duration_sec(row: dict) -> float | None:
    dur = row.get("duration_sec")
    if dur is not None:
        if isinstance(dur, bool):
            return None
        try:
            val = float(dur)
        except (TypeError, ValueError):
            return None
        return val if math.isfinite(val) and val >= 0 else None
    start, end = _parse_dt(row.get("started_at")), _parse_dt(row.get("finished_at"))
    if start is not None and end is not None:
        delta = (end - start).total_seconds()
        return delta if math.isfinite(delta) and delta >= 0 else None
    return None


def _single_destination(row: dict) -> str | None:
    """Single non-empty destination model matching gate.trial_cost's strict len == 1 rule.

    Accepts a Python list/tuple or a JSON-encoded list string (as emitted by Databricks SQL JSON exports of ARRAY<STRING>).
    """
    raw = row.get("destination_models")
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return None
    if not isinstance(raw, (list, tuple)) or len(raw) != 1:
        return None
    dest = raw[0]
    return dest if isinstance(dest, str) and dest.strip() else None


def _matching_valid_rows(history: list[dict], model: str) -> list[tuple[dict, str]]:
    """Valid, single-destination rows matching `model` (preferring service-name matches over destination-model matches)."""
    matched_service: list[tuple[dict, str]] = []
    matched_dest: list[tuple[dict, str]] = []
    for row in history:
        if not isinstance(row, dict):
            continue
        if row.get("reward_valid") is not True or not _finite_number(row.get("reward")):
            continue
        dest = _single_destination(row)
        if dest is None:
            continue
        if not _finite_number(row.get("input_tokens"), non_negative=True):
            continue
        if not _finite_number(row.get("output_tokens"), non_negative=True):
            continue
        cache = row.get("cache_tokens")
        if cache is not None and not _finite_number(cache, non_negative=True):
            continue
        if row.get("model") == model:
            matched_service.append((row, dest))
        elif dest == model:
            matched_dest.append((row, dest))
    return matched_service if matched_service else matched_dest


def _resolve_primary(candidates: list[tuple[dict, str]]) -> tuple[list[dict], str | None, list[str]]:
    """Resolve the unique majority destination model and drop fallback rows routing elsewhere.

    Returns (clean_rows, primary_dest, tied_dests). On a top-count tie, fails closed with primary_dest=None and sorted tied_dests.
    """
    if not candidates:
        return [], None, []
    counts = Counter(dest for _, dest in candidates)
    top_count = max(counts.values())
    top_dests = sorted(dest for dest, cnt in counts.items() if cnt == top_count)
    if len(top_dests) > 1:
        return [], None, top_dests
    primary = top_dests[0]
    # Drop single-destination fallback rows that routed to a different destination than the service's primary (matching gate.py fell_back).
    clean = [row for row, dest in candidates if dest == primary]
    return clean, primary, []


def _select_history(
    history: list[dict], model: str, suite: str | None, min_trials: int,
) -> tuple[list[dict], str | None, str, str]:
    """Select matching historical rows: resolve primary within same-suite first when it meets min_trials, else across all suites."""
    candidates = _matching_valid_rows(history, model)
    if not candidates:
        return [], None, "insufficient", ""

    if suite:
        same_suite_cands = [(r, d) for r, d in candidates if r.get("suite") == suite]
        ss_clean, ss_primary, ss_tied = _resolve_primary(same_suite_cands)
        if ss_tied and len(same_suite_cands) >= min_trials:
            return (
                [],
                None,
                "ambiguous",
                f"ambiguous destination model for {model} in suite {suite}: tied between {', '.join(ss_tied)}",
            )
        if len(ss_clean) >= min_trials:
            return ss_clean, ss_primary, "suite", ""

    all_clean, all_primary, all_tied = _resolve_primary(candidates)
    if all_tied:
        return (
            [],
            None,
            "ambiguous",
            f"ambiguous destination model for {model}: tied between {', '.join(all_tied)}",
        )
    if len(all_clean) >= min_trials:
        return all_clean, all_primary, "model_all_suites", ""
    return all_clean, all_primary, "insufficient", ""


def _timing_preview(
    matched: list[dict],
    planned_trials: int,
    min_trials: int,
    n_concurrent: int | None,
    timeout_seconds: int,
    *,
    block_reason: str = "",
) -> dict | None:
    if n_concurrent is None:
        return None
    waves = math.ceil(planned_trials / n_concurrent)
    durs = sorted(d for r in matched if (d := _duration_sec(r)) is not None)
    if block_reason or len(durs) < min_trials:
        reason = block_reason or (
            f"insufficient timing history ({len(durs)} trial{'s' if len(durs) != 1 else ''}; need at least {min_trials})"
        )
        return {
            "known": False,
            "n_concurrent": n_concurrent,
            "timeout_seconds": timeout_seconds,
            "waves": waves,
            "per_trial_median_sec": None,
            "per_trial_p75_sec": None,
            "wall_median_sec": None,
            "wall_p75_sec": None,
            "timeout_risk": None,
            "sample_trials": len(durs),
            "display": "unknown",
            "reason": reason,
        }
    p50_s = statistics.median(durs)
    p75_s = _percentile(durs, 75)
    wall_p50 = waves * p50_s
    wall_p75 = waves * p75_s
    wall_p50_r = round(wall_p50, 1)
    wall_p75_r = round(wall_p75, 1)
    risk = wall_p75 > TIMEOUT_RISK_FRACTION * timeout_seconds
    return {
        "known": True,
        "n_concurrent": n_concurrent,
        "timeout_seconds": timeout_seconds,
        "waves": waves,
        "per_trial_median_sec": round(p50_s, 1),
        "per_trial_p75_sec": round(p75_s, 1),
        "wall_median_sec": wall_p50_r,
        "wall_p75_sec": wall_p75_r,
        "timeout_risk": risk,
        "sample_trials": len(durs),
        "display": f"{wall_p50_r / 60:.1f} min median / {wall_p75_r / 60:.1f} min p75 ({waves} waves @ {n_concurrent} workers)",
        "reason": f"p75 wall-clock ({wall_p75_r / 60:.1f} min) exceeds {TIMEOUT_RISK_FRACTION:.0%} of {timeout_seconds / 60:.0f} min timeout"
        if risk else "",
    }


def _pct_round_half_up(ratio: float) -> int:
    """Half-up integer percentage rounding (parity with JS/TS `Math.floor(ratio * 100 + 0.5 + 1e-12)`)."""
    return math.floor(ratio * 100.0 + 0.5 + 1e-12)


def _trial_requests(row: dict) -> float | None:
    """Extract total gateway requests for one trial row (positive finite number, or None if unavailable)."""
    for key in ("model_requests", "requests", "gateway_requests", "total_requests"):
        val = row.get(key)
        if val is not None and not isinstance(val, bool):
            try:
                num = float(val)
            except (TypeError, ValueError):
                return None
            return num if math.isfinite(num) and num > 0 else None
    parts = [row.get(k) for k in ("requests_2xx", "requests_4xx", "requests_429", "requests_5xx")]
    if any(p is not None for p in parts):
        total = 0.0
        for p in parts:
            if p is None:
                continue
            if isinstance(p, bool):
                return None
            try:
                num = float(p)
            except (TypeError, ValueError):
                return None
            if not math.isfinite(num) or num < 0:
                return None
            total += num
        return total if total > 0 else None
    return None


def _trial_rpm(row: dict) -> float | None:
    """Mean requests-per-minute of one historical trial (`requests / (duration_sec / 60)`)."""
    req = _trial_requests(row)
    dur = _duration_sec(row)
    if req is None or dur is None or dur <= 0:
        return None
    rpm = req / (dur / 60.0)
    return rpm if math.isfinite(rpm) and rpm > 0 else None


def _rate_limit_preview(
    matched: list[dict],
    min_trials: int,
    n_concurrent: int | None,
    rpm_limit: int | float | None,
    burst_factor: float = DEFAULT_BURST_FACTOR,
    *,
    block_reason: str = "",
) -> dict | None:
    if n_concurrent is None or rpm_limit is None:
        return None
    if not _finite_number(rpm_limit) or rpm_limit <= 0:
        raise ValueError(f"rpm_limit must be a positive finite number, got {rpm_limit!r}")
    if not _finite_number(burst_factor) or burst_factor < 1.0:
        raise ValueError(f"burst_factor must be a finite number >= 1.0, got {burst_factor!r}")
    limit_f = float(rpm_limit)
    burst_f = float(burst_factor)
    rpms = sorted(v for r in matched if (v := _trial_rpm(r)) is not None)
    if block_reason or len(rpms) < min_trials:
        reason = block_reason or (
            f"insufficient request-rate history ({len(rpms)} trial{'s' if len(rpms) != 1 else ''}; need at least {min_trials})"
        )
        return {
            "known": False,
            "n_concurrent": n_concurrent,
            "rpm_limit": limit_f,
            "burst_factor": burst_f,
            "per_trial_median_rpm": None,
            "per_trial_p75_rpm": None,
            "projected_median_rpm": None,
            "projected_p75_rpm": None,
            "projected_peak_rpm": None,
            "utilization_p75": None,
            "utilization_peak": None,
            "rate_limit_risk": None,
            "recommended_max_n_concurrent": None,
            "sample_trials": len(rpms),
            "display": "unknown",
            "reason": reason,
        }
    p50_rpm = statistics.median(rpms)
    p75_rpm = _percentile(rpms, 75)
    proj_p50_raw = n_concurrent * p50_rpm
    proj_p75_raw = n_concurrent * p75_rpm
    proj_peak_raw = proj_p75_raw * burst_f
    proj_p50 = round(proj_p50_raw, 1)
    proj_p75 = round(proj_p75_raw, 1)
    proj_peak = round(proj_peak_raw, 1)
    util_p75 = round(proj_p75_raw / limit_f, 3)
    util_peak = round(proj_peak_raw / limit_f, 3)
    risk = proj_peak_raw > RATE_LIMIT_RISK_FRACTION * limit_f
    rec_max = max(1, math.floor((RATE_LIMIT_RISK_FRACTION * limit_f) / (p75_rpm * burst_f)))
    return {
        "known": True,
        "n_concurrent": n_concurrent,
        "rpm_limit": limit_f,
        "burst_factor": burst_f,
        "per_trial_median_rpm": round(p50_rpm, 2),
        "per_trial_p75_rpm": round(p75_rpm, 2),
        "projected_median_rpm": proj_p50,
        "projected_p75_rpm": proj_p75,
        "projected_peak_rpm": proj_peak,
        "utilization_p75": util_p75,
        "utilization_peak": util_peak,
        "rate_limit_risk": risk,
        "recommended_max_n_concurrent": rec_max,
        "sample_trials": len(rpms),
        "display": (
            f"{proj_p50:.1f} median / {proj_p75:.1f} p75 / {proj_peak:.1f} peak RPM "
            f"vs {limit_f:g} RPM limit ({_pct_round_half_up(util_peak)}% peak; {n_concurrent} workers)"
        ),
        "reason": (
            f"projected peak RPM ({proj_peak:.1f}) exceeds {_pct_round_half_up(RATE_LIMIT_RISK_FRACTION)}% of {limit_f:g} RPM limit "
            f"(recommend n_concurrent <= {rec_max})"
            if risk else ""
        ),
    }


def suite_task_count(path: Path) -> int:
    """Count tasks in a Harbor suite YAML (plain YAML; supports `tasks:` and `datasets[].task_names`, failing closed on unpinned datasets)."""
    import yaml
    from cap_harbor import plain_yaml

    text = path.read_text()
    if found := plain_yaml.problems(text):
        raise ValueError(f"{path.name}: not plain YAML: {'; '.join(found)}")
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError as e:
        raise ValueError(f"{path.name}: not valid YAML ({e})") from None
    if not isinstance(data, dict):
        raise ValueError(f"{path.name}: expected a YAML mapping with tasks or datasets")

    total = 0
    if (tasks := data.get("tasks")) is not None:
        if not isinstance(tasks, list):
            raise ValueError(f"{path.name}: tasks must be a list")
        total += len(tasks)

    if (datasets := data.get("datasets")) is not None:
        if not isinstance(datasets, list):
            raise ValueError(f"{path.name}: datasets must be a list")
        for idx, ds in enumerate(datasets):
            if not isinstance(ds, dict):
                raise ValueError(f"{path.name}: datasets[{idx}] must be a mapping")
            names = ds.get("task_names")
            if not isinstance(names, list) or not names or not all(isinstance(n, str) and n.strip() for n in names):
                raise ValueError(f"{path.name}: datasets[{idx}] must list non-empty task_names to count offline")
            total += len(names)

    if total < 1:
        raise ValueError(f"{path.name}: expected a non-empty tasks or datasets.task_names list")
    return total


def _preview_impl(
    tasks: int,
    attempts: int,
    model: str,
    prices: dict,
    history: Iterable[dict],
    *,
    suite: str | None = None,
    min_trials: int = DEFAULT_MIN_TRIALS,
    n_concurrent: int | None = None,
    timeout_seconds: int = DEFAULT_TIMEOUT_SECONDS,
    rpm_limit: int | float | None = None,
    burst_factor: float = DEFAULT_BURST_FACTOR,
) -> tuple[dict, float | None, float | None]:
    tasks = _positive_int(tasks, "tasks")
    attempts = _positive_int(attempts, "attempts")
    min_trials = _positive_int(min_trials, "min_trials")
    timeout_seconds = _positive_int(timeout_seconds, "timeout_seconds")
    if n_concurrent is not None:
        n_concurrent = _positive_int(n_concurrent, "n_concurrent")
    if not isinstance(model, str) or not model.strip():
        raise ValueError("model must be a non-empty string")
    if isinstance(history, (str, bytes)):
        raise ValueError("history must be an iterable of trial row dicts")
    model = model.strip()
    rows = history if isinstance(history, list) else list(history)

    planned_trials = tasks * attempts
    matched, dest_model, scope, scope_reason = _select_history(rows, model, suite, min_trials)
    timing = _timing_preview(matched, planned_trials, min_trials, n_concurrent, timeout_seconds, block_reason=scope_reason)
    rate_limit = _rate_limit_preview(
        matched, min_trials, n_concurrent, rpm_limit, burst_factor, block_reason=scope_reason,
    )

    base = {
        "model": model,
        "destination_model": dest_model,
        "suite": suite,
        "tasks": tasks,
        "attempts": attempts,
        "planned_trials": planned_trials,
        "sample_trials": len(matched),
        "history_scope": scope,
        "timing": timing,
        "rate_limit": rate_limit,
    }
    if scope_reason or len(matched) < min_trials or dest_model is None:
        reason = scope_reason or (
            f"insufficient usage history for {model} ({len(matched)} valid non-fallback trial"
            f"{'s' if len(matched) != 1 else ''}; need at least {min_trials})"
        )
        return (
            {
                **base,
                "known": False,
                "per_trial_median_usd": None,
                "per_trial_p75_usd": None,
                "estimated_median_usd": None,
                "estimated_p75_usd": None,
                "price_kind": None,
                "price_source": None,
                "display": "unknown",
                "reason": reason,
            },
            None,
            None,
        )

    price_entry = (prices or {}).get(dest_model)
    if price_entry is None:
        return (
            {
                **base,
                "known": False,
                "per_trial_median_usd": None,
                "per_trial_p75_usd": None,
                "estimated_median_usd": None,
                "estimated_p75_usd": None,
                "price_kind": None,
                "price_source": None,
                "display": "unknown",
                "reason": f"{dest_model} has no price in prices.yaml",
            },
            None,
            None,
        )

    gate = _gate()
    costs = sorted(
        c
        for r in matched
        if (c := gate.trial_cost({**r, "destination_models": [dest_model]}, prices)) is not None
    )
    if len(costs) < min_trials:
        return (
            {
                **base,
                "sample_trials": len(costs),
                "known": False,
                "per_trial_median_usd": None,
                "per_trial_p75_usd": None,
                "estimated_median_usd": None,
                "estimated_p75_usd": None,
                "price_kind": price_entry.get("kind"),
                "price_source": price_entry.get("source"),
                "display": "unknown",
                "reason": f"insufficient priceable trials for {model} ({len(costs)}; need at least {min_trials})",
            },
            None,
            None,
        )

    p50_usd = statistics.median(costs)
    p75_usd = _percentile(costs, 75)
    est_p50 = p50_usd * planned_trials
    est_p75 = p75_usd * planned_trials
    est_p50_r = round(est_p50, 2)
    est_p75_r = round(est_p75, 2)
    scope_note = ", cross-suite" if suite and scope == "model_all_suites" else ""
    return (
        {
            **base,
            "sample_trials": len(costs),
            "known": True,
            "per_trial_median_usd": round(p50_usd, 4),
            "per_trial_p75_usd": round(p75_usd, 4),
            "estimated_median_usd": est_p50_r,
            "estimated_p75_usd": est_p75_r,
            "price_kind": price_entry.get("kind"),
            "price_source": price_entry.get("source"),
            "display": f"${est_p50_r:.2f} median / ${est_p75_r:.2f} p75 ({planned_trials} trials; {price_entry.get('kind')} prices, n={len(costs)}{scope_note})",
            "reason": "",
        },
        est_p50,
        est_p75,
    )


def preview(
    tasks: int,
    attempts: int,
    model: str,
    prices: dict,
    history: Iterable[dict],
    *,
    suite: str | None = None,
    min_trials: int = DEFAULT_MIN_TRIALS,
    n_concurrent: int | None = None,
    timeout_seconds: int = DEFAULT_TIMEOUT_SECONDS,
    rpm_limit: int | float | None = None,
    burst_factor: float = DEFAULT_BURST_FACTOR,
) -> dict:
    """Estimate cost (median and p75), optional wall-clock time, and optional rate-limit risk for a single-model Harbor run.

    Returns `known=False` and `display="unknown"` (never $0 or a hard-coded default) whenever fewer than `min_trials` valid
    non-fallback trials exist for `model`, its primary destination model is ambiguous, or its destination model is missing from `prices`.
    """
    result, _, _ = _preview_impl(
        tasks, attempts, model, prices, history,
        suite=suite, min_trials=min_trials, n_concurrent=n_concurrent, timeout_seconds=timeout_seconds,
        rpm_limit=rpm_limit, burst_factor=burst_factor,
    )
    return result


def preview_arms(
    tasks: int,
    attempts: int,
    models: list[str] | tuple[str, ...],
    prices: dict,
    history: Iterable[dict],
    *,
    suite: str | None = None,
    min_trials: int = DEFAULT_MIN_TRIALS,
    n_concurrent: int | None = None,
    timeout_seconds: int = DEFAULT_TIMEOUT_SECONDS,
    rpm_limits: dict[str, int | float] | None = None,
    burst_factor: float = DEFAULT_BURST_FACTOR,
    concurrent_arms: int = 1,
) -> dict:
    """Preview a multi-arm run: each arm from its own model's history; total cost is unknown if any arm is unknown; wall-clock is sized
    by the slowest arm; optional rate-limit summary flags both per-service throttling (`rate_limit_risk`) and unequal cross-arm exposure
    (`asymmetric_throttle_risk`)."""
    if isinstance(models, (str, bytes)) or not isinstance(models, (list, tuple)) or not models:
        raise ValueError("models must be a non-empty list or tuple of model names")
    if isinstance(history, (str, bytes)):
        raise ValueError("history must be an iterable of trial row dicts")
    concurrent_arms = _positive_int(concurrent_arms, "concurrent_arms")
    if rpm_limits is not None and not isinstance(rpm_limits, dict):
        raise ValueError("rpm_limits must be a mapping of model -> positive RPM limit")
    rows = history if isinstance(history, list) else list(history)

    evaluated = [
        _preview_impl(
            tasks, attempts, m, prices, rows,
            suite=suite, min_trials=min_trials, n_concurrent=n_concurrent, timeout_seconds=timeout_seconds,
            rpm_limit=(rpm_limits.get(m.strip()) if rpm_limits is not None else None),
            burst_factor=burst_factor,
        )
        for m in models
    ]
    arms = [res for res, _, _ in evaluated]
    unknown_cost = [a for a in arms if not a["known"]]
    if unknown_cost:
        cost_known = False
        est_p50 = None
        est_p75 = None
        cost_display = "unknown"
        cost_reason = "; ".join(f"{a['model']}: {a['reason']}" for a in unknown_cost)
    else:
        cost_known = True
        est_p50 = round(sum(raw_p50 for _, raw_p50, _ in evaluated if raw_p50 is not None), 2)
        est_p75 = round(sum(raw_p75 for _, _, raw_p75 in evaluated if raw_p75 is not None), 2)
        cost_display = f"${est_p50:.2f} median / ${est_p75:.2f} p75 ({len(arms)} arms)"
        cost_reason = ""

    timing = None
    if n_concurrent is not None:
        unknown_timing = [a for a in arms if not a["timing"] or not a["timing"]["known"]]
        if unknown_timing:
            timing = {
                "known": False,
                "n_concurrent": n_concurrent,
                "timeout_seconds": timeout_seconds,
                "slowest_arm": None,
                "wall_median_sec": None,
                "wall_p75_sec": None,
                "timeout_risk": None,
                "display": "unknown",
                "reason": "; ".join(f"{a['model']}: {a['timing']['reason']}" for a in unknown_timing),
            }
        else:
            slowest = max(arms, key=lambda a: (a["timing"]["wall_p75_sec"], a["timing"]["wall_median_sec"]))
            st = slowest["timing"]
            timing = {
                "known": True,
                "n_concurrent": n_concurrent,
                "timeout_seconds": timeout_seconds,
                "slowest_arm": slowest["model"],
                "wall_median_sec": st["wall_median_sec"],
                "wall_p75_sec": st["wall_p75_sec"],
                "timeout_risk": st["timeout_risk"],
                "display": f"{st['wall_median_sec'] / 60:.1f} min median / {st['wall_p75_sec'] / 60:.1f} min p75 (slowest arm: {slowest['model']})",
                "reason": st["reason"],
            }

    rate_limit = None
    if n_concurrent is not None and rpm_limits is not None:
        unknown_rl = []
        for a in arms:
            rl = a.get("rate_limit")
            if rl is None:
                unknown_rl.append(f"{a['model']}: no rpm_limit configured")
            elif not rl["known"]:
                unknown_rl.append(f"{a['model']}: {rl['reason']}")
        if unknown_rl:
            rate_limit = {
                "known": False,
                "n_concurrent": n_concurrent,
                "concurrent_arms": concurrent_arms,
                "burst_factor": float(burst_factor),
                "highest_utilization_arm": None,
                "max_utilization_peak": None,
                "min_utilization_peak": None,
                "rate_limit_risk": None,
                "asymmetric_throttle_risk": None,
                "service_aggregates": {},
                "display": "unknown",
                "reason": "; ".join(unknown_rl),
            }
        else:
            # Aggregate peak RPM per service when multiple arms execute concurrently on the same service.
            by_svc: dict[str, list[dict]] = {}
            for a in arms:
                by_svc.setdefault(a["model"], []).append(a["rate_limit"])
            service_aggregates: dict[str, dict] = {}
            for svc_name, rls in sorted(by_svc.items()):
                active_on_svc = min(concurrent_arms, len(rls))
                # Sort descending by peak RPM so worst-case active subset is bounded conservatively.
                top_peaks = sorted((r["projected_peak_rpm"] for r in rls), reverse=True)[:active_on_svc]
                agg_peak = round(sum(top_peaks), 1)
                svc_limit = rls[0]["rpm_limit"]
                agg_util = round(agg_peak / svc_limit, 3)
                svc_risk = agg_peak > RATE_LIMIT_RISK_FRACTION * svc_limit
                service_aggregates[svc_name] = {
                    "active_arms": active_on_svc,
                    "rpm_limit": svc_limit,
                    "projected_peak_rpm": agg_peak,
                    "utilization_peak": agg_util,
                    "rate_limit_risk": svc_risk,
                }
            # Effective per-arm utilization and risk account for shared-service concurrency under concurrent_arms:
            # when multiple concurrent arms share a model service, each arm faces the service's aggregate utilization/risk.
            def _arm_effective(a: dict) -> tuple[float, float, bool]:
                agg = service_aggregates[a["model"]]
                if agg["active_arms"] > 1:
                    return (agg["utilization_peak"], agg["projected_peak_rpm"], bool(agg["rate_limit_risk"]))
                rl = a["rate_limit"]
                return (rl["utilization_peak"], rl["projected_peak_rpm"], bool(rl["rate_limit_risk"]))

            effective = [(a, *_arm_effective(a)) for a in arms]
            highest_arm, _, _, _ = max(effective, key=lambda item: (item[1], item[2]))
            utils = [item[1] for item in effective]
            max_u = max(utils)
            min_u = min(utils)
            any_arm_risk = any(a["rate_limit"]["rate_limit_risk"] for a in arms)
            any_svc_risk = any(s["rate_limit_risk"] for s in service_aggregates.values())
            rl_risk = any_arm_risk or any_svc_risk
            distinct_arm_risks = {item[3] for item in effective}
            asym_risk = len(arms) >= 2 and (
                len(distinct_arm_risks) > 1
                or ((max_u - min_u) >= ASYMMETRIC_THROTTLE_SPREAD and max_u >= ASYMMETRIC_THROTTLE_MIN_PEAK_UTIL)
            )
            reasons: list[str] = []
            if any_arm_risk:
                for a in arms:
                    if a["rate_limit"]["rate_limit_risk"]:
                        reasons.append(f"{a['model']}: {a['rate_limit']['reason']}")
            elif any_svc_risk:
                for svc_name, agg in service_aggregates.items():
                    if agg["rate_limit_risk"]:
                        reasons.append(
                            f"shared service {svc_name} aggregate peak RPM ({agg['projected_peak_rpm']:.1f}) across "
                            f"{agg['active_arms']} concurrent arms exceeds {_pct_round_half_up(RATE_LIMIT_RISK_FRACTION)}% of "
                            f"{agg['rpm_limit']:g} RPM limit"
                        )
            if asym_risk:
                reasons.append(
                    f"asymmetric throttle exposure across arms ({_pct_round_half_up(min_u)}%..{_pct_round_half_up(max_u)}% peak RPM utilization; "
                    "unequal 429/retry rates break paired arm exchangeability)"
                )
            rate_limit = {
                "known": True,
                "n_concurrent": n_concurrent,
                "concurrent_arms": concurrent_arms,
                "burst_factor": float(burst_factor),
                "highest_utilization_arm": highest_arm["model"],
                "max_utilization_peak": max_u,
                "min_utilization_peak": min_u,
                "rate_limit_risk": rl_risk,
                "asymmetric_throttle_risk": asym_risk,
                "service_aggregates": service_aggregates,
                "display": (
                    f"{_pct_round_half_up(max_u)}% max peak RPM utilization ({highest_arm['model']}; "
                    f"range {_pct_round_half_up(min_u)}%..{_pct_round_half_up(max_u)}%, "
                    f"{concurrent_arms} concurrent arm{'s' if concurrent_arms != 1 else ''})"
                ),
                "reason": "; ".join(reasons),
            }

    return {
        "tasks": arms[0]["tasks"],
        "attempts": arms[0]["attempts"],
        "planned_trials": sum(a["planned_trials"] for a in arms),
        "known": cost_known,
        "estimated_median_usd": est_p50,
        "estimated_p75_usd": est_p75,
        "display": cost_display,
        "reason": cost_reason,
        "timing": timing,
        "rate_limit": rate_limit,
        "arms": arms,
    }


def _format_text(result: dict) -> str:
    if "arms" in result:
        lines = [f"Total cost: {result['display']}" + (f" ({result['reason']})" if result["reason"] else "")]
        if result["timing"]:
            t = result["timing"]
            lines.append(f"Wall-clock: {t['display']}" + (f" [TIMEOUT RISK: {t['reason']}]" if t["timeout_risk"] else
                         (f" ({t['reason']})" if not t["known"] and t["reason"] else "")))
        if result.get("rate_limit"):
            rl = result["rate_limit"]
            flags = []
            if rl["rate_limit_risk"]:
                flags.append("RATE LIMIT RISK")
            if rl["asymmetric_throttle_risk"]:
                flags.append("ASYMMETRIC THROTTLE RISK")
            suffix = (
                f" [{' / '.join(flags)}: {rl['reason']}]"
                if flags
                else (f" ({rl['reason']})" if not rl["known"] and rl["reason"] else "")
            )
            lines.append(f"Rate limit: {rl['display']}{suffix}")
        for a in result["arms"]:
            line = f"  - {a['model']}: {a['display']}" + (f" ({a['reason']})" if a["reason"] else "")
            if a["timing"]:
                at = a["timing"]
                line += f" | time: {at['display']}" + (" [TIMEOUT RISK]" if at["timeout_risk"] else "")
            if a.get("rate_limit"):
                arl = a["rate_limit"]
                line += f" | rpm: {arl['display']}" + (" [RATE LIMIT RISK]" if arl["rate_limit_risk"] else "")
            lines.append(line)
        return "\n".join(lines)
    lines = [f"{result['model']}: {result['display']}" + (f" ({result['reason']})" if result["reason"] else "")]
    if result["timing"]:
        t = result["timing"]
        lines.append(f"Wall-clock: {t['display']}" + (f" [TIMEOUT RISK: {t['reason']}]" if t["timeout_risk"] else
                     (f" ({t['reason']})" if not t["known"] and t["reason"] else "")))
    if result.get("rate_limit"):
        rl = result["rate_limit"]
        lines.append(
            f"Rate limit: {rl['display']}"
            + (
                f" [RATE LIMIT RISK: {rl['reason']}]"
                if rl["rate_limit_risk"]
                else (f" ({rl['reason']})" if not rl["known"] and rl["reason"] else "")
            )
        )
    return "\n".join(lines)


def _parse_rpm_limits(raw_limits: list[str] | None, models: list[str]) -> tuple[float | None, dict[str, float] | None]:
    if not raw_limits:
        return None, None
    single_val: float | None = None
    per_model: dict[str, float] = {}
    for entry in raw_limits:
        item = entry.strip()
        if "=" in item:
            m, v_str = item.split("=", 1)
            m = m.strip()
            if not m:
                raise ValueError(f"invalid --rpm-limit {entry!r}: empty model name")
            val = float(v_str.strip())
            if not math.isfinite(val) or val <= 0:
                raise ValueError(f"invalid --rpm-limit {entry!r}: must be a positive finite number")
            per_model[m] = val
        else:
            val = float(item)
            if not math.isfinite(val) or val <= 0:
                raise ValueError(f"invalid --rpm-limit {entry!r}: must be a positive finite number")
            single_val = val
    if len(models) == 1:
        m0 = models[0].strip()
        return per_model.get(m0, single_val), None
    out: dict[str, float] = {}
    for m in models:
        ms = m.strip()
        if ms in per_model:
            out[ms] = per_model[ms]
        elif single_val is not None:
            out[ms] = single_val
    return None, out


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description="Pre-run cost, wall-clock, and rate-limit preview from harbor_trial_usage JSON rows and prices.yaml")
    p.add_argument("--from-json", required=True, help="JSON file containing a list of harbor_trial_usage-shaped trial rows")
    group = p.add_mutually_exclusive_group(required=True)
    group.add_argument("--suite", help="Suite YAML path (resolved via --code-dir if relative) to count tasks and scope history")
    group.add_argument("--tasks", type=int, help="Number of tasks in the planned run")
    p.add_argument("--attempts", type=int, required=True, help="Planned attempts per task")
    p.add_argument("--model", action="append", required=True, help="Model service or destination model (repeatable for multi-arm runs)")
    p.add_argument("--prices", default="", help="prices.yaml path (absolute or relative to --code-dir); defaults to <code-dir>/prices.yaml")
    p.add_argument("--code-dir", default="", help="evals/harbor directory for resolving relative --suite and --prices paths")
    p.add_argument("--n-concurrent", type=int, default=None, help="Planned worker concurrency per arm (enables wall-clock & rate-limit sizing)")
    p.add_argument("--timeout-seconds", type=int, default=DEFAULT_TIMEOUT_SECONDS, help="Job harbor task timeout in seconds (default 7200)")
    p.add_argument("--min-trials", type=int, default=DEFAULT_MIN_TRIALS, help="Minimum historical trials required before estimating")
    p.add_argument(
        "--rpm-limit",
        action="append",
        default=None,
        help="Gateway RPM limit (`300` or repeatable `MODEL=300`; enables rate_limit_risk & asymmetric_throttle_risk checks)",
    )
    p.add_argument(
        "--burst-factor",
        type=float,
        default=DEFAULT_BURST_FACTOR,
        help=f"Peak burst multiplier applied to p75 per-trial RPM (default {DEFAULT_BURST_FACTOR})",
    )
    p.add_argument(
        "--concurrent-arms",
        type=int,
        default=1,
        help="Number of arms firing concurrently on shared services (default 1 for interleaved round-by-round runs)",
    )
    p.add_argument("--json", action="store_true", dest="as_json", help="Print JSON output")
    a = p.parse_args(argv)

    gate = _gate()
    try:
        history_raw = json.loads(Path(a.from_json).read_text())
    except (OSError, json.JSONDecodeError) as e:
        p.error(f"--from-json {a.from_json!r}: {e}")
    if not isinstance(history_raw, list) or not all(isinstance(r, dict) for r in history_raw):
        p.error("--from-json must contain a JSON list of trial row objects")

    suite_name = a.suite
    try:
        if a.suite:
            suite_path = gate.resolve_path(a.suite, a.code_dir or None)
            if suite_path is None or not suite_path.is_file():
                p.error(f"--suite {a.suite!r} not found")
            tasks = suite_task_count(suite_path)
        else:
            tasks = a.tasks

        prices_path = gate.resolve_prices_path(a.prices or None, a.code_dir or None)
        prices = gate.load_prices(prices_path) if prices_path else {}
        single_rpm, rpm_limits = _parse_rpm_limits(a.rpm_limit, a.model)

        if len(a.model) == 1:
            res = preview(
                tasks, a.attempts, a.model[0], prices, history_raw,
                suite=suite_name, min_trials=a.min_trials, n_concurrent=a.n_concurrent, timeout_seconds=a.timeout_seconds,
                rpm_limit=single_rpm, burst_factor=a.burst_factor,
            )
        else:
            res = preview_arms(
                tasks, a.attempts, a.model, prices, history_raw,
                suite=suite_name, min_trials=a.min_trials, n_concurrent=a.n_concurrent, timeout_seconds=a.timeout_seconds,
                rpm_limits=rpm_limits, burst_factor=a.burst_factor, concurrent_arms=a.concurrent_arms,
            )
    except (OSError, ValueError) as e:
        p.error(str(e))
    print(json.dumps(res, indent=2) if a.as_json else _format_text(res))


if __name__ == "__main__":
    main()
