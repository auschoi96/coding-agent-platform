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
) -> dict:
    """Estimate cost (median and p75) and optional wall-clock time for a single-model Harbor run.

    Returns `known=False` and `display="unknown"` (never $0 or a hard-coded default) whenever fewer than `min_trials` valid
    non-fallback trials exist for `model`, its primary destination model is ambiguous, or its destination model is missing from `prices`.
    """
    result, _, _ = _preview_impl(
        tasks, attempts, model, prices, history,
        suite=suite, min_trials=min_trials, n_concurrent=n_concurrent, timeout_seconds=timeout_seconds,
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
) -> dict:
    """Preview a multi-arm run: each arm from its own model's history; total cost is unknown if any arm is unknown; wall-clock is sized
    by the slowest arm."""
    if isinstance(models, (str, bytes)) or not isinstance(models, (list, tuple)) or not models:
        raise ValueError("models must be a non-empty list or tuple of model names")
    if isinstance(history, (str, bytes)):
        raise ValueError("history must be an iterable of trial row dicts")
    rows = history if isinstance(history, list) else list(history)

    evaluated = [
        _preview_impl(
            tasks, attempts, m, prices, rows,
            suite=suite, min_trials=min_trials, n_concurrent=n_concurrent, timeout_seconds=timeout_seconds,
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
        "arms": arms,
    }


def _format_text(result: dict) -> str:
    if "arms" in result:
        lines = [f"Total cost: {result['display']}" + (f" ({result['reason']})" if result["reason"] else "")]
        if result["timing"]:
            t = result["timing"]
            lines.append(f"Wall-clock: {t['display']}" + (f" [TIMEOUT RISK: {t['reason']}]" if t["timeout_risk"] else
                         (f" ({t['reason']})" if not t["known"] and t["reason"] else "")))
        for a in result["arms"]:
            line = f"  - {a['model']}: {a['display']}" + (f" ({a['reason']})" if a["reason"] else "")
            if a["timing"]:
                at = a["timing"]
                line += f" | time: {at['display']}" + (" [TIMEOUT RISK]" if at["timeout_risk"] else "")
            lines.append(line)
        return "\n".join(lines)
    lines = [f"{result['model']}: {result['display']}" + (f" ({result['reason']})" if result["reason"] else "")]
    if result["timing"]:
        t = result["timing"]
        lines.append(f"Wall-clock: {t['display']}" + (f" [TIMEOUT RISK: {t['reason']}]" if t["timeout_risk"] else
                     (f" ({t['reason']})" if not t["known"] and t["reason"] else "")))
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description="Pre-run cost and wall-clock preview from harbor_trial_usage JSON rows and prices.yaml")
    p.add_argument("--from-json", required=True, help="JSON file containing a list of harbor_trial_usage-shaped trial rows")
    group = p.add_mutually_exclusive_group(required=True)
    group.add_argument("--suite", help="Suite YAML path (resolved via --code-dir if relative) to count tasks and scope history")
    group.add_argument("--tasks", type=int, help="Number of tasks in the planned run")
    p.add_argument("--attempts", type=int, required=True, help="Planned attempts per task")
    p.add_argument("--model", action="append", required=True, help="Model service or destination model (repeatable for multi-arm runs)")
    p.add_argument("--prices", default="", help="prices.yaml path (absolute or relative to --code-dir); defaults to <code-dir>/prices.yaml")
    p.add_argument("--code-dir", default="", help="evals/harbor directory for resolving relative --suite and --prices paths")
    p.add_argument("--n-concurrent", type=int, default=None, help="Planned worker concurrency per arm (enables wall-clock sizing)")
    p.add_argument("--timeout-seconds", type=int, default=DEFAULT_TIMEOUT_SECONDS, help="Job harbor task timeout in seconds (default 7200)")
    p.add_argument("--min-trials", type=int, default=DEFAULT_MIN_TRIALS, help="Minimum historical trials required before estimating")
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

        if len(a.model) == 1:
            res = preview(
                tasks, a.attempts, a.model[0], prices, history_raw,
                suite=suite_name, min_trials=a.min_trials, n_concurrent=a.n_concurrent, timeout_seconds=a.timeout_seconds,
            )
        else:
            res = preview_arms(
                tasks, a.attempts, a.model, prices, history_raw,
                suite=suite_name, min_trials=a.min_trials, n_concurrent=a.n_concurrent, timeout_seconds=a.timeout_seconds,
            )
    except (OSError, ValueError) as e:
        p.error(str(e))
    print(json.dumps(res, indent=2) if a.as_json else _format_text(res))


if __name__ == "__main__":
    main()
