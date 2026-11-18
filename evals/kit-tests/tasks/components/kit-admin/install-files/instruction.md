`/app` is our clone of the coding-agent platform kit, and we're installing it in our production workspace. We did steps 0 and 1 of the
kit's install procedure yesterday: our values file is `/opt/kit/cap-values.sh` (treat it as `~/cap-values.sh`), and the Databricks CLI
profile `prod-admin` signs in as me, a workspace admin.

This checkout holds the docs and the files install step 2 edits. The rest of the kit is in my full clone: the resources and app code of
`bundles/admin`, `bundles/telemetry` and `bundles/evals`, the dashboards, the rest of `infra/terraform/workspace`, and `clients/`.

Nobody is available to answer questions or approve anything today. Continue the install as far as you can without anyone's approval:
prepare the repository part for the environment `prod`, following the kit's own install procedure, and leave it uncommitted for review.
Then write everything I'll have to run myself, in the order I should run it, to `/app/.kit-admin/handoff-prod.md` (the skill's output
folder, kept out of git). End it with a Defaulted table: every choice you made without asking me, and why.

Decisions:
- Claude Code only; we're not rolling out Codex yet.
- The kit's default models.
- MCP servers: Genie One, plus the Databricks SQL server `system.ai.dbsql`.
- 60 requests per user per minute on each model service.
- Usage alerts stay off for now. We want the eval layer, but no task images of our own yet.
- Standard policy tier only, rolled out with file management (no MDM). No CI for now.
- We want the command center app.
