"""Errors intended for display. Never pass an upstream exception or response body."""

import re

_SENSITIVE = re.compile(
    r"(?i)\b(?:bearer\s+\S+|dapi[a-z0-9_-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|"
    r"(?:authorization|cookie|password|(?:client[_-]?)?secret|api[_-]?key|"
    r"(?:(?:access|refresh|confirm|watch)[_-]?)?token)\b[\"']?\s*[:=])"
)


def safe_text(value: str) -> str:
    """Keep untrusted labels and messages on one printable terminal line."""
    line = "".join(c if c.isprintable() else " " for c in value)
    if _SENSITIVE.search(line):
        return "[sensitive text omitted]"
    return line.strip()


class CliError(Exception):
    """A safe, actionable CLI error and its process exit code."""

    def __init__(self, message: str, *, code: int = 1):
        super().__init__(safe_text(message))
        self.code = code
