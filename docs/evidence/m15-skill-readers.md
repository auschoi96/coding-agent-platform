# Skills on customer storage: the publish recipe and who can read a skill (2026-11-18)

Why: `.agents/skills/kit-admin/change.md`'s skill recipe and the grants a developer needs to read a published skill were untested. The
kit's own workspace keeps its catalog on Databricks default storage, where skill files can't be uploaded (gap 41).

## Where
- **Not the dev workspace.** Its only external location (on the workspace's own S3 bucket) fails Unity Catalog's credential check:
  `validate-credentials` reports that Unity Catalog can't assume the IAM role ("the AWS IAM role in the Unity Catalog credential is not
  configured correctly"). A scratch schema on that location took `create-skill`, and the upload failed with the same error.
- **A second workspace whose own catalog is on customer storage** (an S3 bucket behind an external location that passes validation,
  except the file-events check, which skills don't use). Everything below ran there in a scratch schema, deleted afterwards.

## The recipe, word for word
As the catalog's owner, with `NAME=release-notes V=2`: `create-skill`, then `fs cp -r --overwrite skills/release-notes/v2/release-notes
dbfs:/Skills/<catalog>/<schema>/release-notes-v2` (exit 0), then `finalize-skill`, which read `SKILL.md` (bundle name `release-notes` and
its description). `get-skill` printed the bundle name, and `fs cat` of `SKILL.md` was identical to the repository's file.

## Who can read it
A throwaway service principal read the skill as itself (local helper `~/.cap-dev/tmp/skill-reader-test/reader-test.sh`, not kit code:
it publishes the scratch skill, creates the principal with a 1-hour secret that is never printed, and deletes the grant, skill, schema
and principal on exit). It ran twice, with the same results: once with only the `workspace-access` entitlement, and once with only
`workspace-consume`, which `cap-probe` has. A new service principal has no entitlements, and then every call fails with "This API is
disabled for users without the databricks-sql-access or workspace-access or workspace-consume entitlements".

`ug` reads a skill with three calls (`src/ucode/skills_api.py` at `5f72236`): the skill's metadata (`/api/2.1/unity-catalog/skills/…`,
what `get-skill` calls), a listing of its folder (`/api/2.0/fs/directories/Skills/…`, `fs ls`) and each file (`/api/2.0/fs/files/Skills/…`,
`fs cat`). The test made all three at each step, adding one grant at a time:

| The reader has | `get-skill` | `fs ls` of the skill's folder | `fs cat` of `SKILL.md` |
|---|---|---|---|
| no grants | denied: no `USE CATALOG` on the catalog | "no such directory" | "file does not exist" |
| `USE_CATALOG` on the catalog, `USE_SCHEMA` on the schema | ok | "no such directory" | "file does not exist" |
| plus `READ_VOLUME` on the schema | ok | ok | ok, identical |
| the same, for a version published after that grant (`release-notes-v1`; second run only) | not run | not run | ok, identical |
| plus `READ_VOLUME` on the skill | ok | ok | ok, identical |

- `READ_VOLUME` on the schema reaches every skill in it, as it reaches volumes, including versions published later, so one grant per
  skills schema covers every version. Terraform now grants `USE_SCHEMA` and `READ_VOLUME` on `cap_skills_beta` and `cap_skills_stable`
  to `model_service_users` and `cap-probe` (`databricks_grant.skill_readers`). Their `USE_CATALOG` was already there: `catalog_users`
  for the developers, `catalog_probe` for `cap-probe`.
- Without `READ_VOLUME`, the files look missing rather than forbidden (gap 73).

## Not tested
- `ug configure` installing a published skill: that needs the skill in the workspace's published config, and that workspace's config
  belongs to another kit installation. The test made the same three calls `ug` makes.
- Publishing as `cap-ci` into `cap_skills_stable`: the recipe ran as the catalog's owner in a scratch schema.
