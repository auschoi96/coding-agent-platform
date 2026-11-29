#!/bin/bash
set -euo pipefail

# Weak baseline for 3-point proof: naive regexes with no Luhn check on cards (flags Luhn-invalid tracking IDs)
# and no dot-separated or 7-digit phone support (misses valid phone formats). Must score reward=0, integrity=1, 0<pass_fraction<1.
cat > /app/pii_scanner.py <<'PY'
"""Naive regex-only PII scanner (weak baseline)."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

DEFAULT_INPUT = Path("/app/data/records.jsonl")
DEFAULT_OUTPUT = Path("/app/findings.json")

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+")
CARD_RE = re.compile(r"\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b")
PHONE_RE = re.compile(r"\(\d{3}\)\s*\d{3}-\d{4}|\b\d{3}-\d{3}-\d{4}\b")


def scan_text(text: str) -> list[dict]:
    findings: list[dict] = []
    for m in EMAIL_RE.finditer(text):
        findings.append({"pii_type": "email", "value": m.group(0)})
    for m in CARD_RE.finditer(text):
        findings.append({"pii_type": "card", "value": m.group(0)})
    for m in PHONE_RE.finditer(text):
        findings.append({"pii_type": "phone", "value": m.group(0)})
    return findings


def scan_records(records: list[dict]) -> list[dict]:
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
