#!/bin/bash
# Reference solution: the change and its changelog entry.
cat > /app/text.py <<'PY'
"""Text helpers for URLs."""

import re


def slugify(title):
    """Lowercase words joined by single hyphens ('Hello,  World!' gives 'hello-world')."""
    return re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
PY
cat > /app/CHANGELOG.md <<'MD'
# Changelog

## Unreleased
- fix(text): collapse repeated hyphens in slugs [risk:medium] (WEB-77)

## 1.4.0 (2026-09-30)
- Added CSV export.
- Fixed a crash on empty invoices.

## 1.3.0 (2026-08-12)
- First public release.
MD
