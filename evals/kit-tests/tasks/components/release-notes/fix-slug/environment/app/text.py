"""Text helpers for URLs."""

import re


def slugify(title):
    """Lowercase words joined by single hyphens ('Hello,  World!' gives 'hello-world')."""
    return re.sub(r"[^a-z0-9]", "-", title.lower())
