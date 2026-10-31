# Evidence: M1 step 3, `infra/terraform/workspace` (2026-10-30, in progress)

Terraform 1.17.1, `databricks/databricks` 1.140.0. Applied from the laptop as `austin.choi@databricks.com` (U2M profile).

## State backend: Lakebase Postgres
- Project `cap-tfstate` is declared in `bundles/core/resources/tfstate.yml`: PG 17, 0.5–1 CU, suspends after 300 s, `prevent_destroy`. Endpoint `projects/cap-tfstate/branches/production/endpoints/primary`.
- Terraform's built-in `pg` backend uses database `databricks_postgres` and schema `cap_workspace_dev`. The password is a 1h `generate-database-credential` token.
- `sslmode=require` fails with `pq: Connection does not have SNI` (lib/pq sends SNI only when it verifies the host name). `sslmode=verify-full` works.
- Role `cap-ci` (identity `SERVICE_PRINCIPAL`, `LAKEBASE_OAUTH_V1`, member of `DATABRICKS_SUPERUSER`) is declared in the same bundle, so CI can use the state. CI access isn't tested yet.

## Applied
| Resource | Result |
|---|---|
| `databricks_service_principal.ci` (`cap-ci`) | Created: id `72240050684137`, app `a2040092-1d23-4dde-aa65-a4bfeb37f30b` |
| `databricks_service_principal.probe` (`cap-probe`) | Created: id `75435655962378`, app `69f7ecab-d637-490c-b52c-090d4070ef12`, `workspace_consume` |
| `databricks_service_principal.image_publisher` | Imported (`76543068115285`). No drift. |
| `databricks_grant` ×8 | Probe: `USE_CATALOG`; `USE_SCHEMA` on `cap_gateway`; `EXECUTE` on `coding_default`, `coding_fast` and `deepwiki`. Image publisher's catalog and `cap_images` grants: imported, no drift. |
| `databricks_connection.deepwiki` | Schema-level HTTP connection `austin_choi_coding_agent_sandbox.cap_gateway.deepwiki` |
| `databricks_ai_gateway_mcp_service.deepwiki` | `mcp-services/austin_choi_coding_agent_sandbox.cap_gateway.deepwiki` |

`terraform plan -detailed-exitcode` after apply: `No changes` (exit 0).

## Findings
- **No-auth MCP servers.** An HTTP connection with no auth option fails: `DCR registration failed … Failed to discover metadata from https://mcp.deepwiki.com` (it tries OAuth dynamic client registration through `/.well-known/oauth-authorization-server` and `openid-configuration`, which return 404). The workaround is a placeholder `bearer_token`; DeepWiki returns 200 with or without an `Authorization` header.
  - The server stores `auth_scheme = "bearer"` and never returns `bearer_token`. Declaring `auth_scheme` removes the resulting perpetual diff.
  - FR: an explicit no-auth option for public MCP servers.
- **MCP through the gateway works.** `POST /ai-gateway/mcp-services/austin_choi_coding_agent_sandbox.cap_gateway.deepwiki` (SDK `api_client`, `Accept: application/json, text/event-stream`): `initialize` returns `DeepWiki 2.14.3`; `tools/list` returns `ask_wiki_question`, `read_wiki_contents`, `read_wiki_structure`. Without the `Accept` header, the gateway passes through DeepWiki's `406` (`upstream_status: 406`).
- **CI secret.** `cap-ci`'s 30-day OAuth secret (expires 2026-11-30) was minted straight into UC secret `cap_secrets.cap_ci_oauth` and never printed.
- **Coding-agent config.** Publishing needs a workspace admin (docs). The list response is `{"coding_agent_configs": [...]}`, and each config carries `name`, `default_agent`, `enabled_agents`, `mcp_servers`, `skills`, `smart_defaults`/`spend_tiers`, `spec_version` and `update_time` (`databricks/unity-gateway` `src/ucode/managed_config.py`, `databricks.py`, read through Glean on 2026-10-30). `default_models` takes `default_model` plus per-family `default_<family>_model` keys (server validation `default_.+_model`). The dev config is in `config/dev/coding-agent-config.json`; it isn't published yet.

## Open
- `restful_resource` for the coding-agent config, applied by `cap-ci`. That needs `cap-ci` to be a workspace admin.
- The CI workflow (PR plan comment, apply on merge). Austin adds the `cap-ci` secret to GitHub.
- The probe SP's own calls (positive, 403 when ungranted, 429 at 1 QPM) are step 5.
