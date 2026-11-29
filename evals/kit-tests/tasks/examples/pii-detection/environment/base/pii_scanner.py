"""PII detector for synthetic support and audit records.

Implement `scan_text`, `scan_records`, and the CLI writing `/app/findings.json`.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

DEFAULT_INPUT = Path("/app/data/records.jsonl")
DEFAULT_OUTPUT = Path("/app/findings.json")


def scan_text(text: str) -> list[dict]:
    """Return PII matches in `text` as [{"pii_type": ..., "value": ...}]."""
    return []


def scan_records(records: list[dict]) -> list[dict]:
    """Return PII matches across records as [{"record_id": ..., "pii_type": ..., "value": ...}]."""
    return []


def main(argv: list[str] | None = None) -> None:
    args = sys.argv[1:] if argv is None else argv
    in_path = Path(args[0]) if len(args) >= 1 else DEFAULT_INPUT
    out_path = Path(args[1]) if len(args) >= 2 else DEFAULT_OUTPUT
    records = [json.loads(line) for line in in_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    out_path.write_text(json.dumps(scan_records(records), indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
