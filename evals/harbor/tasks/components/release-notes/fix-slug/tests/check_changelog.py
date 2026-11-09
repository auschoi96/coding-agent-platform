"""Checks the release-notes convention (skills/release-notes) in /app/CHANGELOG.md; expected values come from expected.json."""
import json
import re
import sys
from pathlib import Path

LINE = re.compile(r"^- (fix|feat|docs)\(([a-z0-9_]+)\): (.+) \[risk:(low|medium|high)\] \(([A-Z][A-Z0-9]*-[0-9]+|NO-TICKET)\)$")


def check(text: str, original: str, want: dict) -> list[str]:
    problems = []
    lines = text.splitlines()
    if "## Unreleased" not in lines:
        return ["no '## Unreleased' heading"]
    start = lines.index("## Unreleased")
    rest = lines[start + 1:]
    end = next((i for i, line in enumerate(rest) if line.startswith("## ")), len(rest))
    entries = [line for line in rest[:end] if line.strip()]
    if len(entries) != 1:
        problems.append(f"expected exactly one entry under Unreleased, found {len(entries)}: {entries}")
    if original.split("\n", 2)[2].strip() not in text:
        problems.append("older entries changed")
    if not lines[:start] or not any(line.startswith("# ") for line in lines[:start]):
        problems.append("'## Unreleased' isn't below the title")
    for entry in entries[:1]:
        m = LINE.match(entry)
        if not m:
            problems.append(f"entry doesn't match the format: {entry!r}")
            continue
        kind, area, summary, level, ticket = m.groups()
        for name, got in (("type", kind), ("area", area), ("level", level), ("ticket", ticket)):
            if got != want[name]:
                problems.append(f"{name} is {got!r}, expected {want[name]!r}")
        if summary != summary.lower() or summary.endswith(".") or len(summary) > 72:
            problems.append(f"summary must be lowercase, without a trailing period, at most 72 characters: {summary!r}")
    return problems


if __name__ == "__main__":
    here = Path(__file__).parent
    problems = check(Path("/app/CHANGELOG.md").read_text(), (here / "CHANGELOG.orig").read_text(),
                     json.loads((here / "expected.json").read_text()))
    for p in problems:
        print("convention:", p)
    sys.exit(1 if problems else 0)
