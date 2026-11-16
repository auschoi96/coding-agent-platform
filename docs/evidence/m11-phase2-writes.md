# Evidence: command-center writes as the signed-in admin (M11 Phase 2 spikes, 2026-11-16)

Question: can the command center make its Phase 2 changes (publish the coding-agent config, change who may call a model service) with
the signed-in admin's own token, so the app's service principal needs no privileges? Earlier spike S1 (2026-11-11) found that an app's
user token can carry only `sql`, `ai-gateway` and `workspace.workspace:read` among the scopes the command center needs, and not
`unity-catalog`, so the Unity Catalog permissions API is out of reach.

## Method
A throwaway Databricks App `cap-scratch-writes` (Python, not kit code), with user scopes `sql` and `ai-gateway`, was created by the
developer and deleted after the run. The admin opened it in a browser and pressed a button. Both writes were no-ops:
- **A.** PATCH `/api/ai-gateway/v2/coding-agent-configs/<id>` with the content the config already had (the same `update_mask` as
  Terraform's: `default_agent,enabled_agents,mcp_servers,skills,smart_defaults`).
- **A2.** The same PATCH carrying the `spec_version` read before A.
- **B.** `GRANT EXECUTE ON MODEL SERVICE <catalog>.cap_gateway.coding_fast TO <the admin>`, a privilege the admin already held, through
  the SQL Statement Execution API.

The page and the app log showed status codes and booleans only.

## Results
| Check | Result |
|---|---|
| A. Config PATCH with the user token (`ai-gateway`) | 200; content unchanged; `updated_user_id` became the admin's, so the write ran as the admin |
| A2. PATCH with the earlier `spec_version` | 200; `spec_version` stayed 1 after A, so it isn't a revision counter and this couldn't test a stale edit |
| B. SQL `GRANT … ON MODEL SERVICE` with the user token (`sql`) | `SUCCEEDED`; the privilege is still held. `SHOW GRANTS ON MODEL SERVICE` works too; `ON SERVICE` is a syntax error |

After the run the config's `update_time` was new and its content and `spec_version` unchanged, so Terraform (which keeps only `name` and
`spec_version` as outputs) sees nothing to change: a plan as `cap-ci` afterwards said "No changes" (exit 0). Every machine's updater runs `ug configure` again once, because it keys on `update_time`
(gap 65).

## What this means for Phase 2
- **The admin's own token covers config writes and grants.** Config publishes go through `ai-gateway` and grants through SQL (`sql`;
  revokes are the same statement form but untested). The app's service principal needs no write privileges, and every change is made and audited as the admin.
- **Creating model services isn't covered.** Their API is Unity Catalog's, which an app's user token can't reach (S1). An app service
  principal that created them would need `USE CATALOG`, `USE SCHEMA` and `CREATE SERVICE` on `cap_gateway` plus `EXECUTE` on each
  destination model, and would own them for good (gap 46). A recreated app gets a new service principal, so the services would be left
  without an owner the app can act as. Keep model services in `bundles/core`.
- **No server-side check for concurrent edits was found:** `spec_version` doesn't change on a PATCH. The app has to compare `update_time`
  before it publishes, which leaves a short race.
- **Untested:** a grant to a principal that doesn't hold the privilege yet, and a revoke. B was a no-op, so it shows that the statement
  runs under the user token, not that a real change does.
