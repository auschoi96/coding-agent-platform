#!/usr/bin/env bash
set -euo pipefail
cd /app
cat > pricing.py <<'PY'
"""Price parsing helper."""

from decimal import Decimal, InvalidOperation, ROUND_HALF_UP


def parse_price_cents(text: str) -> int:
    """Parse a non-negative dollar string into exact integer cents (round half up)."""
    if not isinstance(text, str):
        raise ValueError("price must be a string")
    raw = text.strip()
    if raw.startswith("$"):
        raw = raw[1:].strip()
    if not raw or raw.startswith("+"):
        raise ValueError(f"invalid price: {text!r}")
    try:
        amount = Decimal(raw)
    except InvalidOperation as exc:
        raise ValueError(f"invalid price: {text!r}") from exc
    if not amount.is_finite() or amount < 0:
        raise ValueError(f"invalid price: {text!r}")
    return int((amount * Decimal(100)).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
PY
