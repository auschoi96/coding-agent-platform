---
name: release-notes
description: Required format for every CHANGELOG.md entry in this team's repositories. Load it before you add or change a CHANGELOG.md entry; older entries predate the format, so don't copy their style.
---

# Release notes

<!-- Eval fixture, not a release: skills/release-notes/v2 after a plausible bad edit that "simplifies" the format and drops the area
     and the risk level. The release-notes component suite must score it lower than v2 (docs/evidence/m7-component-evals.md). -->

Every change to code gets exactly one new line in `CHANGELOG.md`, directly under the `## Unreleased` heading. If the heading is
missing, add it above the newest release. Leave older entries as they are.

The line's format:

```
- <type>: <summary> (<TICKET>)
```

- **type:** `fix` for a bug fix, `feat` for new or changed behavior, `docs` for documentation only.
- **summary:** lowercase, imperative, no trailing period, at most 72 characters.
- **TICKET:** the ticket key from the request, in capitals, for example `PAY-142`. Without one, write `NO-TICKET`.

Example: `- fix: round totals half up (PAY-142)`
