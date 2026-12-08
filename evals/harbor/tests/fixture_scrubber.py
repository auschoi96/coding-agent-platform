"""Deterministic recorded-row fixture scrubber & validator (H8 / E1.9 + 12-05 false-positive rule).

Scrubs live-shaped `harbor_trials`, `harbor_trial_usage`, and `harbor_gate_results` JSON fixtures so
checked-in golden fixtures never carry secrets, real emails, workspace hostnames, or personal IDs,
while leaving ordinary code, model names, semver strings, task names, and `card.*` labels intact.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from cap_harbor import integrity, quality

_WORKSPACE_HOST_RE = re.compile(r"\b[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.cloud\.databricks\.com\b", re.IGNORECASE)
_WORKSPACE_URL_RE = re.compile(r"https?://[A-Za-z0-9.-]+\.(?:cloud\.databricks\.com|azuredatabricks\.net|gcp\.databricks\.com)\b", re.IGNORECASE)
_EMAIL_RE = re.compile(r"(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b")
_SYNTHETIC_DOMAINS = frozenset({"example.com", "example.org", "example.net", "example.invalid"})
_SYNTHETIC_SUFFIXES = (".example", ".invalid", ".test", ".localhost")
_SENSITIVE_KEY_NAMES = frozenset({"requester", "user_email", "created_by", "approved_by", "workspace_url"})


def _scrub_email(match: re.Match[str]) -> str:
    dom = match.group(2).lower()
    if dom in _SYNTHETIC_DOMAINS or dom.endswith(_SYNTHETIC_SUFFIXES):
        return match.group(0)
    return "redacted@example.invalid"


def scrub_text(text: str) -> str:
    """Scrub credentials, Databricks workspace hostnames, and non-synthetic emails without altering ordinary code."""
    cleaned = integrity.redact(text)
    cleaned = _WORKSPACE_URL_RE.sub("https://workspace.example.invalid", cleaned)
    cleaned = _WORKSPACE_HOST_RE.sub("workspace.example.invalid", cleaned)
    cleaned = _EMAIL_RE.sub(_scrub_email, cleaned)
    return cleaned


def scrub_recorded_row(value: Any, *, key_name: str | None = None) -> Any:
    """Recursively scrub a recorded-row JSON structure (dicts, lists, strings) deterministically."""
    if isinstance(value, str):
        if key_name in _SENSITIVE_KEY_NAMES and value.strip():
            if "@" in value:
                return _EMAIL_RE.sub(_scrub_email, value)
            if key_name == "workspace_url":
                return "https://workspace.example.invalid"
        return scrub_text(value)
    if isinstance(value, list):
        return [scrub_recorded_row(item) for item in value]
    if isinstance(value, dict):
        return {str(k): scrub_recorded_row(v, key_name=str(k).lower()) for k, v in value.items()}
    return value


def find_fixture_hygiene_issues(path: Path) -> list[str]:
    """Fail-closed hygiene audit on a checked-in recorded-row fixture JSON file."""
    issues: list[str] = []
    text = path.read_text(encoding="utf-8")
    if _WORKSPACE_HOST_RE.search(text) or _WORKSPACE_URL_RE.search(text):
        issues.append(f"{path.name}: contains Databricks workspace hostname")
    if integrity.SECRET.search(text):
        issues.append(f"{path.name}: matches integrity.SECRET pattern")
    for m in _EMAIL_RE.finditer(text):
        dom = m.group(2).lower()
        if dom not in _SYNTHETIC_DOMAINS and not dom.endswith(_SYNTHETIC_SUFFIXES):
            issues.append(f"{path.name}: contains non-synthetic email domain {dom}")
            break
    # Verify JSON parses cleanly and passes detect-secrets --no-verify.
    json.loads(text)
    hits = quality.detect_secrets_findings(path.parent, require_installed=True)
    for h in hits:
        if Path(str(h.get("file", ""))).name == path.name:
            issues.append(f"{path.name}: detect-secrets hit ({h.get('rule')})")
    return issues
