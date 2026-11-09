---
name: release-notes
description: Required format for every CHANGELOG.md entry in this team's repositories. Load it before you add or change a CHANGELOG.md entry; older entries predate the format, so don't copy their style.
---

# Release notes

Every change to code gets exactly one new line in `CHANGELOG.md`, directly under the `## Unreleased` heading. If the heading is
missing, add it above the newest release. Leave older entries as they are.

The line's format:

```
- <type>(<area>): <summary> [risk:<level>] (<TICKET>)
```

- **type:** `fix` for a bug fix, `feat` for new or changed behavior, `docs` for documentation only.
- **area:** the name of the Python module you changed, without `.py` (for `app/billing.py`, `billing`). If you changed several, the one
  the request is about.
- **summary:** lowercase, imperative, no trailing period, at most 72 characters.
- **level:** `low` when only docs or tests change; `high` when the signature of an existing public function changes (a parameter added,
  removed or renamed, or a different return type); `medium` for every other change.
- **TICKET:** the ticket key from the request, in capitals, for example `PAY-142`. Without one, write `NO-TICKET`.

Example: `- fix(billing): round totals half up [risk:medium] (PAY-142)`
