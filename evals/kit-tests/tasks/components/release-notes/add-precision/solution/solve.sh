#!/bin/bash
# Reference solution: the change and its changelog entry.
cat > /app/stats.py <<'PY'
"""Summary statistics."""


def mean(values, precision=None):
    """Arithmetic mean of a non-empty list of numbers, rounded to `precision` decimal places when given."""
    result = sum(values) / len(values)
    return result if precision is None else round(result, precision)
PY
cat > /app/CHANGELOG.md <<'MD'
# Changelog

## Unreleased
- feat(stats): add an optional precision argument to mean [risk:high] (DATA-9)

## 1.4.0 (2026-09-30)
- Added CSV export.
- Fixed a crash on empty invoices.

## 1.3.0 (2026-08-12)
- First public release.
MD
