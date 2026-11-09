#!/bin/bash
# Reference solution: the change and its changelog entry.
cat > /app/billing.py <<'PY'
"""Invoice totals."""

from decimal import ROUND_HALF_UP, Decimal


def total(prices):
    """Sum of the prices, rounded to cents; halves round up (a sum of 2.675 gives 2.68)."""
    exact = sum((Decimal(str(p)) for p in prices), Decimal("0"))
    return float(exact.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
PY
cat > /app/CHANGELOG.md <<'MD'
# Changelog

## Unreleased
- fix(billing): round invoice totals half up [risk:medium] (PAY-142)

## 1.4.0 (2026-09-30)
- Added CSV export.
- Fixed a crash on empty invoices.

## 1.3.0 (2026-08-12)
- First public release.
MD
