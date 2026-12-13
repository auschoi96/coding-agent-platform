"""Shared pure helpers for Harbor Job fallback-model exhaustion early stop (next10, zero-mid-run-write design).

Queries the narrow kit-owned view `cap_evals.harbor_live_trial_usage` (keyed by P3-0 `request_tags['cap.run_id']` and
`['cap.trial_id']`) between interleaved rounds with ZERO mid-run writes to `harbor_trials`:
- Exact rational arithmetic (`fractions.Fraction`) so 20% boundaries (2/10, 3/15, 10/50, 14/70, 20/100) never suffer
  IEEE-754 floating-point drift.
- Exact `gate.py` hf4 parity (`own_service_destination_models` + `other_service_names` + `configured_aux_services`), so
  healthy auxiliary calls (e.g. Claude Code `coding_fast` Haiku) never cause false early stops.
- Fail-open on AI Gateway ingestion lag (~25 min): unsettled trials (0 rows or empty destination models) never count as
  fallbacks. Short runs under ~30 min rarely fire due to lag; long multi-round runs save the most wasted spend.
"""

from __future__ import annotations

import json
from collections import defaultdict
from fractions import Fraction
from pathlib import Path
from typing import Any, Iterable

EARLY_STOP_REASON = "early_stop_fallback_exhaustion"
EARLY_STOP_FILE = "early_stop.json"
DEFAULT_MAX_FALLBACK_PCT = 20
DEFAULT_MIN_FALLBACK_TRIALS = 2


def _field(row: Any, key: str) -> Any:
    return row.get(key) if isinstance(row, dict) else getattr(row, key, None)


def normalize_service_name(name: str) -> str:
    """Strip any `<provider>/` prefix from a UC gateway service name (matches gate.py parse_configured_aux_services)."""
    tok = name.strip()
    return tok.split("/", 1)[1].strip() if "/" in tok else tok


def is_fallback_destinations(
    destination_models: Iterable[str] | None,
    configured_primary: str | None,
) -> bool:
    """True when settled gateway `destination_models` contain a model other than `configured_primary`.

    Fail-open on gateway ingestion lag: empty/None `destination_models` or missing `configured_primary` returns False.
    """
    if not configured_primary or not destination_models:
        return False
    filtered = [m for m in destination_models if isinstance(m, str) and m]
    if not filtered:
        return False
    return len(filtered) > 1 or filtered[0] != configured_primary


def row_fell_back(
    row: Any,
    configured_primary: str | None,
    configured_aux_services: Iterable[str] | None = None,
) -> bool:
    """True iff `row` hit a fallback destination on its own model service OR called a non-own service not in
    `configured_aux_services` (mirrors `gate.py:trial_fell_back` / hf4).

    Fail-open on gateway ingestion lag: when settled destination models are absent/empty and no unauthorized other
    service was called, returns False so telemetry lag never triggers a false early stop.
    """
    if not configured_primary:
        return False

    other_raw = _field(row, "other_service_names")
    if other_raw is not None:
        other_svcs = [normalize_service_name(s) for s in other_raw if isinstance(s, str) and s.strip()]
        if other_svcs:
            if configured_aux_services is None:
                return True
            aux_norm = {normalize_service_name(s) for s in configured_aux_services if isinstance(s, str) and s.strip()}
            if any(s not in aux_norm for s in other_svcs):
                return True
        own = [m for m in (_field(row, "own_service_destination_models") or ()) if isinstance(m, str) and m]
        if own:
            return is_fallback_destinations(own, configured_primary)
        if other_svcs:
            return False

    return is_fallback_destinations(_field(row, "destination_models"), configured_primary)


def count_live_fallback_trials(
    live_rows: Iterable[Any],
    *,
    own_service: str,
    configured_primary: str | None,
    configured_aux_services: Iterable[str] | None = None,
) -> int:
    """Count distinct `trial_name`s in `cap_evals.harbor_live_trial_usage` rows `(trial_name, service_name, destination_models)`
    whose settled gateway calls fell back from `configured_primary` (or called an unauthorized non-own service).

    Aggregates per-service rows into the exact hf4 `(own_service_destination_models, other_service_names, destination_models)`
    shape and delegates to `row_fell_back()`. Fails open on gateway ingestion lag (0 rows -> 0 fallbacks).
    """
    if not configured_primary:
        return 0
    own_norm = normalize_service_name(own_service)
    own_dests: dict[str, set[str]] = defaultdict(set)
    all_dests: dict[str, set[str]] = defaultdict(set)
    other_svcs: dict[str, set[str]] = defaultdict(set)
    seen_trials: set[str] = set()

    for row in live_rows:
        tname = _field(row, "trial_name") or _field(row, "trial_id")
        if not tname:
            continue
        tid = str(tname)
        seen_trials.add(tid)
        raw_svc = _field(row, "service_name")
        dests = [m for m in (_field(row, "destination_models") or ()) if isinstance(m, str) and m]
        all_dests[tid].update(dests)
        if raw_svc is None or not str(raw_svc).strip():
            # Unattributed MODEL_SERVICE call (matches harbor_trial_usage.sql.tftpl '__unattributed__')
            if dests:
                other_svcs[tid].add("__unattributed__")
        else:
            svc_norm = normalize_service_name(str(raw_svc))
            if svc_norm == own_norm:
                own_dests[tid].update(dests)
            else:
                other_svcs[tid].add(svc_norm)

    count = 0
    for tid in sorted(seen_trials):
        synth = {
            "own_service_destination_models": sorted(own_dests[tid]),
            "other_service_names": sorted(other_svcs[tid]),
            "destination_models": sorted(all_dests[tid]),
        }
        if row_fell_back(synth, configured_primary, configured_aux_services):
            count += 1
    return count


def should_stop_for_fallbacks(
    *,
    planned_trials: int,
    fallback_trials: int,
    max_fallback_pct: int = DEFAULT_MAX_FALLBACK_PCT,
    min_fallback_trials: int = DEFAULT_MIN_FALLBACK_TRIALS,
) -> tuple[bool, str | None]:
    """Exact rational early-stop predicate: trips strictly when `fallback_trials / planned_trials > max_fallback_pct / 100`
    and `fallback_trials >= min_fallback_trials` (no floating-point division)."""
    if not isinstance(max_fallback_pct, int) or isinstance(max_fallback_pct, bool) or not (0 <= max_fallback_pct <= 100):
        raise ValueError(f"max_fallback_pct must be an integer in [0, 100], got {max_fallback_pct!r}")
    if planned_trials <= 0 or fallback_trials < min_fallback_trials:
        return False, None
    if Fraction(fallback_trials, planned_trials) > Fraction(max_fallback_pct, 100):
        return (
            True,
            f"{EARLY_STOP_REASON}: {fallback_trials} of {planned_trials} planned trials "
            f"({fallback_trials}/{planned_trials} > {max_fallback_pct}%) ran on a fallback model "
            "(remaining rounds skipped to prevent wasted spend)",
        )
    return False, None


def write_early_stop_marker(
    run_dir: Path,
    *,
    message: str,
    fallback_trials: int,
    planned_trials: int,
    max_fallback_pct: int = DEFAULT_MAX_FALLBACK_PCT,
    reason: str = EARLY_STOP_REASON,
) -> Path:
    """Persist `<run_dir>/early_stop.json` before `finalize_arm()` and the single end-of-run `append()`."""
    run_dir.mkdir(parents=True, exist_ok=True)
    marker = run_dir / EARLY_STOP_FILE
    payload = {
        "reason": reason,
        "message": message,
        "fallback_trials": int(fallback_trials),
        "planned_trials": int(planned_trials),
        "max_fallback_pct": int(max_fallback_pct),
    }
    marker.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return marker


def read_early_stop_marker(run_dir: Path) -> dict[str, Any] | None:
    """Read `<run_dir>/early_stop.json` if present and valid, else None."""
    marker = run_dir / EARLY_STOP_FILE
    if not marker.is_file():
        return None
    try:
        doc = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(doc, dict) or not isinstance(doc.get("reason"), str) or not doc["reason"].strip():
        return None
    return doc
