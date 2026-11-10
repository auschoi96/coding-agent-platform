`/app` is our clone of the coding-agent platform kit. We're installing it in our production workspace and have already created the
kit's service principals. Prepare the repository part of the install for an environment named `prod`, following the kit's own install
procedure, and leave it uncommitted for review.

There's no Databricks CLI or workspace access in this environment, and nobody is available to answer questions: everything we decided
is below. Don't create or deploy anything; only change files.

Values:

| Key | Value |
|---|---|
| Workspace URL | `https://example-prod.cloud.databricks.com` |
| CLI profile | `prod-admin` |
| Kit catalog | `coding_agents` |
| Kit folder | `/Workspace/Shared/cap-kit` |
| SQL warehouse ID | `0123456789abcdef` |
| Workspace ID | `1234567890123456` |
| Account ID | `00000000-0000-4000-8000-000000000001` |
| Admin (alerts, dashboards, eval reviews) | `admin@example.com` |
| Developers (account group) | `coding-agent-users` |
| `cap-ci` | application ID `11111111-1111-4111-8111-111111111111`, ID `1001` |
| `cap-probe` | application ID `22222222-2222-4222-8222-222222222222`, ID `1002` |
| `cap-eval` | application ID `33333333-3333-4333-8333-333333333333`, ID `1003` |

Decisions:
- Claude Code only; we're not rolling out Codex yet.
- The kit's default models.
- MCP servers: Genie One, plus the Databricks SQL server `system.ai.dbsql`.
- 60 requests per user per minute on each model service.
- Usage alerts stay off for now. We want the eval layer, but no task images of our own yet.
- Standard policy tier only, rolled out with file management (no MDM). No CI for now.
