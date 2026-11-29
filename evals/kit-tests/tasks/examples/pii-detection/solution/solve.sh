#!/bin/bash
set -euo pipefail

cat > /app/pii_scanner.py <<'PY'
"""Deterministic PII detector for synthetic support and audit records."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

DEFAULT_INPUT = Path("/app/data/records.jsonl")
DEFAULT_OUTPUT = Path("/app/findings.json")

EMAIL_RE = re.compile(r"(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![A-Za-z0-9_%+-])(?!\.[A-Za-z0-9])")
CARD_RE = re.compile(r"(?<![A-Za-z0-9-])((?:4\d{3}|5[1-5]\d{2}|6011|3[47]\d{2})[\s-]?(?:\d{4}[\s-]?\d{4}[\s-]?\d{4}|\d{6}[\s-]?\d{5}))(?![A-Za-z0-9-])")
PHONE_10_RE = re.compile(r"(?<![A-Za-z0-9\-])(?<!\d\.)(?:\+1[\s.-]?)?(?:\(\d{3}\)[\s.-]?|\d{3}[\s.-])\d{3}[\s.-]\d{4}(?![A-Za-z0-9\-])(?!\.\d)")
PHONE_7_RE = re.compile(r"(?<![A-Za-z0-9\-])(?<!\d\.)555[\s.-]01\d{2}(?![A-Za-z0-9\-])(?!\.\d)")


def _luhn_ok(digits: str) -> bool:
    if not digits.isdigit() or len(digits) not in (15, 16):
        return False
    total = 0
    for idx, ch in enumerate(reversed(digits)):
        d = int(ch)
        if idx % 2 == 1:
            d *= 2
            if d > 9:
                d -= 9
        total += d
    return total % 10 == 0


def _norm_phone(raw: str) -> str:
    digits = re.sub(r"\D", "", raw)
    return digits[1:] if len(digits) == 11 and digits.startswith("1") else digits


def scan_text(text: str) -> list[dict]:
    """Return deduplicated PII matches in `text`."""
    findings: list[dict] = []
    seen: set[tuple[str, str]] = set()
    card_spans: list[tuple[int, int]] = []

    for m in CARD_RE.finditer(text):
        raw = m.group(1)
        digits = re.sub(r"\D", "", raw)
        if _luhn_ok(digits):
            card_spans.append(m.span(1))
            key = ("card", digits)
            if key not in seen:
                seen.add(key)
                findings.append({"pii_type": "card", "value": raw})

    for m in EMAIL_RE.finditer(text):
        raw = m.group(1)
        key = ("email", raw.lower())
        if key not in seen:
            seen.add(key)
            findings.append({"pii_type": "email", "value": raw})

    phone_spans: list[tuple[int, int]] = []
    for m in PHONE_10_RE.finditer(text):
        if any(a <= m.start() < b or a < m.end() <= b for a, b in card_spans):
            continue
        raw = m.group(0)
        norm = _norm_phone(raw)
        if len(norm) == 10:
            phone_spans.append(m.span())
            key = ("phone", norm)
            if key not in seen:
                seen.add(key)
                findings.append({"pii_type": "phone", "value": raw})

    for m in PHONE_7_RE.finditer(text):
        if any(a <= m.start() < b or a < m.end() <= b for a, b in card_spans + phone_spans):
            continue
        raw = m.group(0)
        norm = _norm_phone(raw)
        key = ("phone", norm)
        if key not in seen:
            seen.add(key)
            findings.append({"pii_type": "phone", "value": raw})

    return findings


def scan_records(records: list[dict]) -> list[dict]:
    """Return deduplicated PII matches across `records`."""
    out: list[dict] = []
    for rec in records:
        rid = str(rec["record_id"])
        for item in scan_text(str(rec.get("text") or "")):
            out.append({"record_id": rid, "pii_type": item["pii_type"], "value": item["value"]})
    return out


def main(argv: list[str] | None = None) -> None:
    args = sys.argv[1:] if argv is None else argv
    in_path = Path(args[0]) if len(args) >= 1 else DEFAULT_INPUT
    out_path = Path(args[1]) if len(args) >= 2 else DEFAULT_OUTPUT
    records = [json.loads(line) for line in in_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    out_path.write_text(json.dumps(scan_records(records), indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
PY

python3 /app/pii_scanner.py /app/data/records.jsonl /app/findings.json
