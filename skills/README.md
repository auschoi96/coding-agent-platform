# skills/

Agent skills the kit rolls out to developers, one folder per skill and version:

```
skills/<name>/v<N>/<name>/SKILL.md
```

- **A version is a folder.** Change a skill by copying its latest `v<N>` to `v<N+1>` and editing the copy, so the old and new versions
  exist side by side: the eval compares them, and staging can run the new one while production keeps the old. Don't edit a version
  that a production config points at.
- **The inner folder is the skill itself,** named like the `name` in its frontmatter, which stays the same across versions. `v<N>` is a
  skill root in Harbor's sense (a folder whose subfolders each hold a `SKILL.md`), so an eval run takes it as is.
- **In Unity Catalog** each version is its own skill, `<catalog>.<schema>.<name>-v<N>` (the config has no version field, gap 63), and
  the coding-agent config of each environment names the versions it ships. On customer-managed storage, `cap-deploy` (`apply` mode,
  inside the approved plan envelope) validates and publishes configured `<catalog>.<cap_skills_stable|cap_skills_beta>.<name>-v<N>`
  bundles before Terraform updates `coding-agent-config.json`, recording a deterministic SHA-256 content digest over sorted
  `(rel_path, bytes)`. Publishing to Unity Catalog is blocked on Default Storage (gap 41), and skills don't reach machines on the MDM
  path (gap 62).
- **No unpublish, and how to roll back.** Published Unity Catalog skill versions cannot be unpublished or overwritten in place: once a
  version `<name>-v<N>` is finalized, `cap-deploy` verifies its SHA-256 content digest against the published files and refuses any
  in-place content edit (`publish a new version`). Rolling back means either pointing `config/<env>/coding-agent-config.json`
  `skills.names` back to an earlier version (`<name>-v<N-1>`, or removing the entry) or publishing a new version (`v<N+1>`) with the
  restored content.

How to roll out a new version, with the eval that has to pass first: `docs/admin-playbook.md` section 6. `release-notes` is the kit's
example: a team convention for changelog entries that an agent can't guess, with the component suite
`evals/kit-tests/suites/components/release-notes.yaml` that measures it (in the kit's own dev; copy the pattern into `evals/harbor/` for yours). v1 and v2 differ only in the description (v2 says when to
load the skill); both pass once the standard tier keeps bundled skills out (`docs/evidence/m7-component-evals.md`).
