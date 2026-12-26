"""Canonical schema and fail-closed validation for named benchmark metrics (tests/metrics.json v1 & v2)."""

from __future__ import annotations

import json
import math
import re
import unicodedata
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

METRIC_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_]{0,63}$")
MAX_DISK_METRICS = 10
MAX_REQUESTED_METRICS = 5
MAX_DESCRIPTION_CHARS = 200
MAX_UNIT_CHARS = 16
MAX_METRICS_JSON_BYTES = 4096
VALID_METRIC_KINDS = ("gating", "side", "continuous")
VALID_METRIC_DIRECTIONS = ("higher_is_better", "lower_is_better")
VALID_METRIC_SOURCES = ("tests", "collector")
VALID_COLLECTOR_PROVENANCES = ("in-container", "parent-process", "oracle-recomputed")
GATING_COLLECTOR_PROVENANCES = ("parent-process", "oracle-recomputed")
_V2_ENTRY_KEYS = frozenset({"description", "kind", "direction", "range", "unit", "tests", "source", "gating_threshold", "provenance"})
_REQUESTED_V2_KEYS = frozenset({"name", "description", "kind", "direction", "range", "unit", "source", "gating_threshold", "provenance"})
_FORBIDDEN_UNICODE_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp"})


def incomplete_required_grading(rewards: Mapping[str, Any]) -> bool:
    """Diagnostic zeros after an incomplete grader cannot authorize further rounds or a score."""
    return ("studio_incomplete" in rewards and "required_failures" not in rewards
            and rewards.get("integrity") != 0)


def complete_studio_control(
    row: Mapping[str, Any], *, require_evidence: bool = False, reference: bool = False, protected: bool = False,
) -> bool:
    """Validate observation controls before publishing reusable trial or calibration evidence.

    The exact verifier emits a failure count on complete runs and studio_incomplete on
    all other paths. A known-answer run also identifies the pair from its input files.
    Keep a genuinely misclassified answer in calibration, including a weak answer that
    passed. An incomplete check cannot establish either a true or a false result.
    """
    if "studio_incomplete" in row:
        return False
    if protected:
        # A zero from a failed verifier is not a successfully rejected answer.
        return (not require_evidence and set(row) == {"reward", "integrity", "metric.answer_correct"}
                and all(type(v) in (int, float) and v in (0, 1) for v in row.values())
                and row["integrity"] == 1 and row["reward"] == row["metric.answer_correct"])
    absent = [k.removeprefix("missing_observation.") for k in row if k.startswith("missing_observation.")]
    if not require_evidence and not absent and "required_failures" not in row:
        return True  # Earlier verifiers have no observation protocol.
    reward, integrity, count = row.get("reward"), row.get("integrity"), row.get("required_failures")
    if any(type(x) not in (float, int) for x in (reward, integrity, count)):
        return False
    if reward not in (0, 1) or integrity != 1 or count < 0 or count > 2**53 - 1 or not float(count).is_integer():
        return False
    if (count == 0) != (reward == 1):
        return False
    scores = {k[7:]: v for k, v in row.items() if k.startswith("metric.")}
    if not scores or not all(type(x) in (float, int) and 0 <= x <= 1 for x in scores.values()):
        return False
    for name in absent:
        marker = row[f"missing_observation.{name}"]
        if not name or name in scores or type(marker) not in (int, float) or marker != 1:
            return False
    if reward == 0 and not any(x < 1 for x in scores.values()):
        return False
    return not (reference and reward == 1 and (absent or any(x < 1 for x in scores.values())))


def _has_forbidden_chars(text: str) -> bool:
    return any(unicodedata.category(ch) in _FORBIDDEN_UNICODE_CATEGORIES for ch in text)


def _check_plain_text(value: Any, label: str, *, max_len: int = MAX_DESCRIPTION_CHARS) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{label} must be a string, got {type(value).__name__}")
    if _has_forbidden_chars(value):
        raise ValueError(f"{label} contains control or invisible Unicode characters")
    cleaned = value.strip()
    if not cleaned:
        raise ValueError(f"{label} must not be empty")
    if len(cleaned) > max_len:
        raise ValueError(f"{label} exceeds {max_len} characters (got {len(cleaned)})")
    return cleaned


def _check_metric_name(name: Any, label: str) -> str:
    if not isinstance(name, str) or not METRIC_NAME_RE.fullmatch(name):
        raise ValueError(f"invalid {label} {name!r}: expected {METRIC_NAME_RE.pattern}")
    return name


def _check_finite_number(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label} must be a finite number, got {type(value).__name__}")
    fval = float(value)
    if not math.isfinite(fval):
        raise ValueError(f"{label} must be finite, got {value!r}")
    return fval


def _check_range(raw_range: Any, label: str) -> list[float]:
    if not isinstance(raw_range, list) or len(raw_range) != 2:
        raise ValueError(f"{label} must be a 2-element [min, max] list")
    lo = _check_finite_number(raw_range[0], f"{label}[0]")
    hi = _check_finite_number(raw_range[1], f"{label}[1]")
    if not lo < hi:
        raise ValueError(f"{label} must satisfy min < max (got [{lo}, {hi}])")
    return [lo, hi]


def _check_kind(raw: Any, label: str) -> str:
    if not isinstance(raw, str) or raw not in VALID_METRIC_KINDS:
        raise ValueError(f"{label} must be one of {list(VALID_METRIC_KINDS)}, got {raw!r}")
    return raw


def _check_direction(raw: Any, label: str) -> str:
    if not isinstance(raw, str) or raw not in VALID_METRIC_DIRECTIONS:
        raise ValueError(f"{label} must be one of {list(VALID_METRIC_DIRECTIONS)}, got {raw!r}")
    return raw


def validate_metric_unit(unit: Any) -> str | None:
    """Validate optional metric unit: None or plain text <= MAX_UNIT_CHARS (16) with no control/format characters.
    Fails closed (raises ValueError) on any invalid value."""
    if unit is None:
        return None
    if not isinstance(unit, str):
        raise ValueError(f"metric unit must be a string or None, got {type(unit).__name__}")
    if _has_forbidden_chars(unit):
        raise ValueError("metric unit contains control or format Unicode characters")
    cleaned = unit.strip()
    if not cleaned:
        raise ValueError("metric unit must not be empty or whitespace-only (use None for unitless)")
    if len(cleaned) > MAX_UNIT_CHARS:
        raise ValueError(f"metric unit exceeds {MAX_UNIT_CHARS} characters (got {len(cleaned)})")
    return cleaned


def normalize_metric_declaration(raw: Mapping[str, Any] | None) -> dict[str, Any]:
    """Normalize a single metric declaration to canonical (kind, direction, range_min, range_max, unit).
    V1 entries without schema v2 fields default to gating, higher_is_better, [0.0, 1.0], unit=None."""
    entry = raw if isinstance(raw, Mapping) else {}
    kind = entry.get("kind", "gating")
    if not isinstance(kind, str) or kind not in VALID_METRIC_KINDS:
        raise ValueError(f"metric kind must be one of {sorted(VALID_METRIC_KINDS)}, got {kind!r}")
    direction = entry.get("direction", "higher_is_better")
    if not isinstance(direction, str) or direction not in VALID_METRIC_DIRECTIONS:
        raise ValueError(f"metric direction must be one of {sorted(VALID_METRIC_DIRECTIONS)}, got {direction!r}")
    if "range" in entry and entry["range"] is not None:
        rng = entry["range"]
        if not isinstance(rng, (list, tuple)) or len(rng) != 2:
            raise ValueError(f"metric range must be a 2-element [min, max] list, got {rng!r}")
        if isinstance(rng[0], bool) or isinstance(rng[1], bool):
            raise ValueError(f"metric range bounds must be numeric, not bool: {rng!r}")
        lo, hi = float(rng[0]), float(rng[1])
    elif "range_min" in entry or "range_max" in entry:
        raw_lo, raw_hi = entry.get("range_min"), entry.get("range_max")
        if raw_lo is None or raw_hi is None or isinstance(raw_lo, bool) or isinstance(raw_hi, bool):
            raise ValueError(f"metric range_min/range_max must both be finite numbers, got ({raw_lo!r}, {raw_hi!r})")
        lo, hi = float(raw_lo), float(raw_hi)
    else:
        lo, hi = 0.0, 1.0
    if not (math.isfinite(lo) and math.isfinite(hi) and lo < hi):
        raise ValueError(f"metric range must satisfy finite min < max, got [{lo!r}, {hi!r}]")
    unit = validate_metric_unit(entry.get("unit"))
    out: dict[str, Any] = {
        "kind": kind,
        "direction": direction,
        "range_min": lo,
        "range_max": hi,
        "unit": unit,
    }
    raw_source = entry.get("source")
    raw_prov = entry.get("provenance")
    if raw_source == "collector":
        if raw_prov is not None and (not isinstance(raw_prov, str) or raw_prov not in VALID_COLLECTOR_PROVENANCES):
            raise ValueError(f"metric provenance must be one of {list(VALID_COLLECTOR_PROVENANCES)}, got {raw_prov!r}")
        eff_prov = raw_prov or "in-container"
        if kind == "gating" and eff_prov not in GATING_COLLECTOR_PROVENANCES:
            raise ValueError(
                f"kind='gating' with source='collector' requires provenance in {list(GATING_COLLECTOR_PROVENANCES)}; "
                f"{eff_prov!r} is refused"
            )
        out["provenance"] = eff_prov
    elif raw_prov is not None:
        raise ValueError("metric provenance is only supported for source='collector'")
    return out


def _check_test_ids(raw_tests: Any, expected_set: set[str], label: str) -> list[str]:
    if not isinstance(raw_tests, list) or not raw_tests:
        raise ValueError(f"{label} must have a non-empty 'tests' list")
    seen_tests: set[str] = set()
    clean_tests: list[str] = []
    for idx, tid in enumerate(raw_tests):
        if not isinstance(tid, str) or not tid.strip():
            raise ValueError(f"{label} tests[{idx}] must be a non-empty string")
        if _has_forbidden_chars(tid):
            raise ValueError(f"{label} tests[{idx}] contains control or invisible Unicode characters")
        if tid in seen_tests:
            raise ValueError(f"{label} contains duplicate test ID {tid!r}")
        if tid not in expected_set:
            raise ValueError(f"{label} references unknown test ID {tid!r} not in expected_tests.json")
        seen_tests.add(tid)
        clean_tests.append(tid)
    return clean_tests


def validate_requested_metrics(raw: str | Sequence[Mapping[str, Any]] | None) -> list[dict[str, Any]]:
    """Validate optional 1..5 `{name, description, ...}` metric specs for wizard / `--metrics-json`.

    v1 items `{name, description}` return exact `{name, description}` dicts.
    v2 items may optionally include `kind`, `direction`, `range`, `unit`, `source`, and `gating_threshold`.
    """
    if raw is None:
        return []
    if isinstance(raw, str):
        if not raw.strip():
            return []
        if len(raw.encode("utf-8")) > MAX_METRICS_JSON_BYTES:
            raise ValueError(f"metrics_json exceeds {MAX_METRICS_JSON_BYTES} bytes")
        try:
            parsed = json.loads(raw)
        except ValueError as exc:
            raise ValueError(f"metrics_json must be valid JSON: {exc}") from exc
    elif isinstance(raw, (list, tuple)):
        parsed = list(raw)
        if len(json.dumps(parsed).encode("utf-8")) > MAX_METRICS_JSON_BYTES:
            raise ValueError(f"metrics payload exceeds {MAX_METRICS_JSON_BYTES} bytes")
    else:
        raise ValueError(f"metrics must be a JSON string or list, got {type(raw).__name__}")

    if not isinstance(parsed, list):
        raise ValueError("metrics_json must decode to a JSON list")
    if not parsed:
        return []
    if len(parsed) > MAX_REQUESTED_METRICS:
        raise ValueError(f"at most {MAX_REQUESTED_METRICS} requested metrics allowed (got {len(parsed)})")

    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for idx, item in enumerate(parsed):
        if not isinstance(item, Mapping):
            raise ValueError(f"metrics[{idx}] must be an object")
        keys = set(item.keys())
        if "name" not in keys or "description" not in keys:
            raise ValueError(f"metrics[{idx}] must have keys 'name' and 'description' (got {sorted(keys)})")
        unknown = sorted(keys - _REQUESTED_V2_KEYS)
        if unknown:
            raise ValueError(f"metrics[{idx}] has unknown key(s): {', '.join(unknown)}")
        name = _check_metric_name(item["name"], f"metrics[{idx}].name")
        if name in seen:
            raise ValueError(f"duplicate requested metric name {name!r}")
        seen.add(name)
        desc = _check_plain_text(item["description"], f"metrics[{idx}].description")
        if keys == {"name", "description"}:
            out.append({"name": name, "description": desc})
            continue
        rec: dict[str, Any] = {"name": name, "description": desc}
        if "kind" in item:
            rec["kind"] = _check_kind(item["kind"], f"metrics[{idx}].kind")
        if "direction" in item:
            rec["direction"] = _check_direction(item["direction"], f"metrics[{idx}].direction")
        rng = [0.0, 1.0]
        if "range" in item:
            rng = _check_range(item["range"], f"metrics[{idx}].range")
            rec["range"] = rng
        if "unit" in item and item["unit"] is not None:
            rec["unit"] = _check_plain_text(item["unit"], f"metrics[{idx}].unit", max_len=MAX_UNIT_CHARS)
        src = item.get("source")
        if src is not None:
            if not isinstance(src, str) or src not in VALID_METRIC_SOURCES:
                raise ValueError(f"metrics[{idx}].source must be one of {list(VALID_METRIC_SOURCES)}")
            rec["source"] = src
        raw_prov = item.get("provenance")
        eff_kind = rec.get("kind", "gating")
        if src == "collector":
            if raw_prov is not None and (not isinstance(raw_prov, str) or raw_prov not in VALID_COLLECTOR_PROVENANCES):
                raise ValueError(f"metrics[{idx}].provenance must be one of {list(VALID_COLLECTOR_PROVENANCES)}")
            eff_prov = raw_prov or "in-container"
            if eff_kind == "gating" and eff_prov not in GATING_COLLECTOR_PROVENANCES:
                raise ValueError(
                    f"metrics[{idx}]: kind='gating' with source='collector' requires provenance in "
                    f"{list(GATING_COLLECTOR_PROVENANCES)}; {eff_prov!r} is refused"
                )
            rec["provenance"] = eff_prov
        elif raw_prov is not None:
            raise ValueError(f"metrics[{idx}].provenance is only supported for source='collector'")
        if "gating_threshold" in item and item["gating_threshold"] is not None:
            if src != "collector" or eff_kind != "gating":
                raise ValueError(f"metrics[{idx}].gating_threshold requires kind='gating' and source='collector'")
            thr = _check_finite_number(item["gating_threshold"], f"metrics[{idx}].gating_threshold")
            if not (rng[0] <= thr <= rng[1]):
                raise ValueError(
                    f"metrics[{idx}].gating_threshold {thr} must lie within range [{rng[0]}, {rng[1]}]"
                )
            rec["gating_threshold"] = thr
        out.append(rec)
    return out


def _validate_v2_doc(
    doc: Mapping[str, Any],
    expected_set: set[str],
    *,
    required_names: Iterable[str] | None = None,
) -> dict[str, Any]:
    sv = doc.get("schema_version")
    if isinstance(sv, bool) or sv != 2:
        raise ValueError(f"unsupported tests/metrics.json schema_version {sv!r}: expected 2")
    extra_top = sorted(set(doc.keys()) - {"schema_version", "metrics"})
    if extra_top or "metrics" not in doc:
        raise ValueError(f"metrics.json v2 must have exact top-level keys 'schema_version' and 'metrics' (got {sorted(doc.keys())})")
    raw_metrics = doc["metrics"]
    if not isinstance(raw_metrics, Mapping) or not raw_metrics:
        raise ValueError("metrics.json v2 'metrics' must be a non-empty JSON object")
    if len(raw_metrics) > MAX_DISK_METRICS:
        raise ValueError(f"tests/metrics.json exceeds maximum of {MAX_DISK_METRICS} metrics (got {len(raw_metrics)})")

    validated_metrics: dict[str, dict[str, Any]] = {}
    for raw_name, entry in raw_metrics.items():
        name = _check_metric_name(raw_name, "metric name")
        if not isinstance(entry, Mapping):
            raise ValueError(f"metric {name!r} entry must be a JSON object")
        unknown = sorted(set(entry.keys()) - _V2_ENTRY_KEYS)
        if unknown:
            raise ValueError(f"metric {name!r} has unknown key(s): {', '.join(unknown)}")
        if "description" not in entry or "kind" not in entry:
            raise ValueError(f"metric {name!r} must include 'description' and 'kind'")
        desc = _check_plain_text(entry["description"], f"metric {name!r} description")
        kind = _check_kind(entry["kind"], f"metric {name!r} kind")
        direction = _check_direction(entry.get("direction", "higher_is_better"), f"metric {name!r} direction")
        rng = _check_range(entry.get("range", [0.0, 1.0]), f"metric {name!r} range")
        unit: str | None = None
        if "unit" in entry and entry["unit"] is not None:
            unit = _check_plain_text(entry["unit"], f"metric {name!r} unit", max_len=MAX_UNIT_CHARS)

        has_tests = "tests" in entry
        raw_source = entry.get("source")
        if raw_source is not None and (not isinstance(raw_source, str) or raw_source not in VALID_METRIC_SOURCES):
            raise ValueError(f"metric {name!r} source must be one of {list(VALID_METRIC_SOURCES)}, got {raw_source!r}")

        raw_prov = entry.get("provenance")
        if raw_source == "collector":
            if has_tests:
                raise ValueError(f"metric {name!r} with source='collector' must not declare 'tests'")
            if raw_prov is not None and (not isinstance(raw_prov, str) or raw_prov not in VALID_COLLECTOR_PROVENANCES):
                raise ValueError(f"metric {name!r} provenance must be one of {list(VALID_COLLECTOR_PROVENANCES)}, got {raw_prov!r}")
            eff_prov = raw_prov or "in-container"
            if kind == "gating" and eff_prov not in GATING_COLLECTOR_PROVENANCES:
                raise ValueError(
                    f"metric {name!r}: kind='gating' with source='collector' requires provenance in "
                    f"{list(GATING_COLLECTOR_PROVENANCES)}; {eff_prov!r} is refused"
                )
            gating_threshold: float | None = None
            if "gating_threshold" in entry and entry["gating_threshold"] is not None:
                if kind != "gating":
                    raise ValueError(f"metric {name!r} gating_threshold is only allowed when kind='gating'")
                thr = _check_finite_number(entry["gating_threshold"], f"metric {name!r} gating_threshold")
                if not (rng[0] <= thr <= rng[1]):
                    raise ValueError(
                        f"metric {name!r} gating_threshold {thr} must lie within range [{rng[0]}, {rng[1]}]"
                    )
                gating_threshold = thr
            clean_entry: dict[str, Any] = {
                "description": desc,
                "kind": kind,
                "direction": direction,
                "range": rng,
                "source": "collector",
                "provenance": eff_prov,
            }
            if gating_threshold is not None:
                clean_entry["gating_threshold"] = gating_threshold
            if unit is not None:
                clean_entry["unit"] = unit
            validated_metrics[name] = clean_entry
        else:
            if not has_tests:
                raise ValueError(f"metric {name!r} must specify either 'tests' or source='collector'")
            if raw_prov is not None:
                raise ValueError(f"metric {name!r} provenance is only supported for source='collector'")
            if "gating_threshold" in entry and entry["gating_threshold"] is not None:
                raise ValueError(f"metric {name!r} gating_threshold is only supported for source='collector'")
            if rng != [0.0, 1.0]:
                raise ValueError(f"metric {name!r} test-based fraction requires range [0.0, 1.0] (got {rng})")
            clean_tests = _check_test_ids(entry["tests"], expected_set, f"metric {name!r}")
            clean_entry = {
                "description": desc,
                "kind": kind,
                "direction": direction,
                "range": rng,
                "tests": clean_tests,
            }
            if raw_source == "tests":
                clean_entry["source"] = "tests"
            if unit is not None:
                clean_entry["unit"] = unit
            validated_metrics[name] = clean_entry

    if required_names is not None:
        required_set = set(required_names)
        missing = [n for n in required_names if n not in validated_metrics]
        if missing:
            raise ValueError(f"tests/metrics.json is missing requested metric(s): {', '.join(missing)}")
        extra = [n for n in validated_metrics if n not in required_set]
        if extra:
            raise ValueError(f"tests/metrics.json has unrequested metric(s): {', '.join(extra)}")
    return {"schema_version": 2, "metrics": validated_metrics}


def validate_metrics_doc(
    doc: Any,
    expected_tests: Iterable[str],
    *,
    required_names: Iterable[str] | None = None,
) -> dict[str, Any]:
    """Validate a parsed `tests/metrics.json` document (v1 or v2) against `expected_tests`.

    v1 documents (no `schema_version` key) keep exact v1 return shape `{name: {description, tests}}`.
    v2 documents (`schema_version: 2`) return `{"schema_version": 2, "metrics": {...}}`.
    """
    expected_list = list(expected_tests)
    expected_set = {t for t in expected_list if isinstance(t, str) and t.strip()}
    if not expected_set:
        raise ValueError("expected_tests must contain at least one test ID")
    if not isinstance(doc, Mapping):
        raise ValueError("tests/metrics.json must be a JSON object")
    if "schema_version" in doc:
        return _validate_v2_doc(doc, expected_set, required_names=required_names)

    if not doc:
        raise ValueError("tests/metrics.json must define at least 1 metric")
    if len(doc) > MAX_DISK_METRICS:
        raise ValueError(f"tests/metrics.json exceeds maximum of {MAX_DISK_METRICS} metrics (got {len(doc)})")

    validated: dict[str, dict[str, Any]] = {}
    for raw_name, entry in doc.items():
        name = _check_metric_name(raw_name, "metric name")
        if not isinstance(entry, Mapping):
            raise ValueError(f"metric {name!r} entry must be a JSON object")
        keys = set(entry.keys())
        if keys != {"description", "tests"}:
            raise ValueError(f"metric {name!r} must have exact keys 'description' and 'tests' (got {sorted(keys)})")
        desc = _check_plain_text(entry["description"], f"metric {name!r} description")
        clean_tests = _check_test_ids(entry["tests"], expected_set, f"metric {name!r}")
        validated[name] = {"description": desc, "tests": clean_tests}

    if required_names is not None:
        required_set = set(required_names)
        missing = [n for n in required_names if n not in validated]
        if missing:
            raise ValueError(f"tests/metrics.json is missing requested metric(s): {', '.join(missing)}")
        extra = [n for n in validated if n not in required_set]
        if extra:
            raise ValueError(f"tests/metrics.json has unrequested metric(s): {', '.join(extra)}")
    return validated


def normalize_metrics_doc(
    doc: Any,
    expected_tests: Iterable[str],
    *,
    required_names: Iterable[str] | None = None,
) -> dict[str, dict[str, Any]]:
    """Return a uniform canonical per-metric dict for both v1 and v2 `tests/metrics.json` documents."""
    validated = validate_metrics_doc(doc, expected_tests, required_names=required_names)
    if isinstance(validated.get("schema_version"), int) and validated.get("schema_version") == 2:
        raw_map = validated["metrics"]
    else:
        raw_map = validated
    normalized: dict[str, dict[str, Any]] = {}
    for name, entry in raw_map.items():
        source = entry.get("source") or ("collector" if "tests" not in entry else "tests")
        normalized[name] = {
            "description": entry["description"],
            "kind": entry.get("kind", "gating"),
            "direction": entry.get("direction", "higher_is_better"),
            "range": list(entry.get("range", [0.0, 1.0])),
            "unit": entry.get("unit"),
            "source": source,
            "provenance": entry.get("provenance") or ("in-container" if source == "collector" else None),
            "tests": list(entry.get("tests") or []),
            "gating_threshold": entry.get("gating_threshold"),
        }
    return normalized


def metric_value_is_valid(value: Any, spec: Mapping[str, Any]) -> tuple[bool, str]:
    """Fail-closed finite and declared-range check for a numeric metric value."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False, f"expected finite number, got {type(value).__name__}"
    fval = float(value)
    if not math.isfinite(fval):
        return False, f"non-finite value {value!r}"
    lo, hi = float(spec["range"][0]), float(spec["range"][1])
    if not (lo <= fval <= hi):
        return False, f"value {fval} outside declared range [{lo}, {hi}]"
    return True, ""


def collector_gate_passed(value: float, spec: Mapping[str, Any]) -> bool:
    """Evaluate a `kind='gating'` collector metric against its threshold (or optimum boundary if omitted)."""
    direction = spec.get("direction", "higher_is_better")
    lo, hi = float(spec["range"][0]), float(spec["range"][1])
    thr = spec.get("gating_threshold")
    if thr is None:
        target = hi if direction == "higher_is_better" else lo
        return abs(float(value) - target) <= 1e-12
    if direction == "higher_is_better":
        return float(value) >= float(thr)
    return float(value) <= float(thr)


def validate_metrics_file(
    metrics_path: Path,
    expected_tests: Iterable[str],
    *,
    required_names: Iterable[str] | None = None,
) -> dict[str, Any]:
    """Read and validate `tests/metrics.json` from disk (fail-closed)."""
    p = Path(metrics_path)
    if p.is_symlink() or not p.is_file():
        raise ValueError(f"metrics file not found or is a symlink: {p}")
    try:
        doc = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"invalid JSON in {p}: {exc}") from exc
    return validate_metrics_doc(doc, expected_tests, required_names=required_names)
