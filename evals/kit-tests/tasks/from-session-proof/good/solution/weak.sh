#!/usr/bin/env bash
set -euo pipefail
cd /app
cat > pricing.py <<'PY'
"""Price parsing helper (weak: binary float + banker's rounding)."""

import math


def parse_price_cents(text: str) -> int:
    """Parse a dollar string into cents using binary float (fails decimal half-up edge cases)."""
    if not isinstance(text, str):
        raise ValueError("price must be a string")
    raw = text.strip().lstrip("$").strip()
    if not raw:
        raise ValueError(f"invalid price: {text!r}")
    val = float(raw)
    if not math.isfinite(val) or val < 0:
        raise ValueError(f"invalid price: {text!r}")
    return int(round(val * 100))
PY
