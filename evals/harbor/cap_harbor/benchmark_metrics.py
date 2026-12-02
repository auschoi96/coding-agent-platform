"""Canonical schema and fail-closed validation for named benchmark metrics (tests/metrics.json)."""

from __future__ import annotations

import json
import re
import unicodedata
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

METRIC_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_]{0,63}$")
MAX_DISK_METRICS = 10
MAX_REQUESTED_METRICS = 5
MAX_DESCRIPTION_CHARS = 200
MAX_METRICS_JSON_BYTES = 4096
_FORBIDDEN_UNICODE_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp"})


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


def validate_requested_metrics(raw: str | Sequence[Mapping[str, Any]] | None) -> list[dict[str, str]]:
    """Validate optional 1..5 `{name, description}` metric specs for wizard / `--metrics-json`."""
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

    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for idx, item in enumerate(parsed):
        if not isinstance(item, Mapping):
            raise ValueError(f"metrics[{idx}] must be an object")
        keys = set(item.keys())
        if keys != {"name", "description"}:
            raise ValueError(f"metrics[{idx}] must have exact keys 'name' and 'description' (got {sorted(keys)})")
        name = _check_metric_name(item["name"], f"metrics[{idx}].name")
        if name in seen:
            raise ValueError(f"duplicate requested metric name {name!r}")
        seen.add(name)
        desc = _check_plain_text(item["description"], f"metrics[{idx}].description")
        out.append({"name": name, "description": desc})
    return out


def validate_metrics_doc(
    doc: Any,
    expected_tests: Iterable[str],
    *,
    required_names: Iterable[str] | None = None,
) -> dict[str, dict[str, Any]]:
    """Validate a parsed `tests/metrics.json` document against `expected_tests`."""
    expected_list = list(expected_tests)
    expected_set = {t for t in expected_list if isinstance(t, str) and t.strip()}
    if not expected_set:
        raise ValueError("expected_tests must contain at least one test ID")
    if not isinstance(doc, Mapping):
        raise ValueError("tests/metrics.json must be a JSON object")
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
        raw_tests = entry["tests"]
        if not isinstance(raw_tests, list) or not raw_tests:
            raise ValueError(f"metric {name!r} must have a non-empty 'tests' list")
        seen_tests: set[str] = set()
        clean_tests: list[str] = []
        for idx, tid in enumerate(raw_tests):
            if not isinstance(tid, str) or not tid.strip():
                raise ValueError(f"metric {name!r} tests[{idx}] must be a non-empty string")
            if _has_forbidden_chars(tid):
                raise ValueError(f"metric {name!r} tests[{idx}] contains control or invisible Unicode characters")
            if tid in seen_tests:
                raise ValueError(f"metric {name!r} contains duplicate test ID {tid!r}")
            if tid not in expected_set:
                raise ValueError(f"metric {name!r} references unknown test ID {tid!r} not in expected_tests.json")
            seen_tests.add(tid)
            clean_tests.append(tid)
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


def validate_metrics_file(
    metrics_path: Path,
    expected_tests: Iterable[str],
    *,
    required_names: Iterable[str] | None = None,
) -> dict[str, dict[str, Any]]:
    """Read and validate `tests/metrics.json` from disk (fail-closed)."""
    p = Path(metrics_path)
    if p.is_symlink() or not p.is_file():
        raise ValueError(f"metrics file not found or is a symlink: {p}")
    try:
        doc = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"invalid JSON in {p}: {exc}") from exc
    return validate_metrics_doc(doc, expected_tests, required_names=required_names)
