# Evidence: M1 step 3, `infra/terraform/workspace` (2026-10-30)

Terraform 1.17.1, `databricks/databricks` 1.140.0. Applied from the laptop as `austin.choi@databricks.com` (U2M profile).

## State backend: Lakebase Postgres
- Project `cap-tfstate` is declared in `bundles/core/resources/tfstate.yml`: PG 17, 0.5–1 CU, suspends after 300 s, `prevent_destroy`. Endpoint `projects/cap-tfstate/branches/production/endpoints/primary`.
- Terraform's built-in `pg` backend uses database `databricks_postgres` and schema `cap_workspace_dev`. The password is a 1h `generate-database-credential` token.
- `sslmode=require` fails with `pq: Connection does not have SNI` (lib/pq sends SNI only when it verifies the host name). `sslmode=verify-full` works.
- Role `cap-ci` (identity `SERVICE_PRINCIPAL`, `LAKEBASE_OAUTH_V1`, member of `DATABRICKS_SUPERUSER`) is declared in the same bundle, so CI can use the state. Verified in the CI rehearsal below.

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
- **No-auth MCP servers.** An HTTP connection with no auth option fails: `DCR registration failed … Failed to discover metadata from https://mcp.deepwiki.com` (it tries OAuth dynamic client registration through `/.well-known/oauth-authorization-server` and `openid-configuration`, which return 404). The workaround was a placeholder `bearer_token`. DeepWiki returns 200 to `initialize` with or without an `Authorization` header. **Correction (2026-10-31):** `tools/call` with any `Authorization` header is rejected ("Authentication is not allowed on the public DeepWiki endpoint"), so the workaround fails for real tool calls; see `m1-client-e2e.md`.
  - The server stores `auth_scheme = "bearer"` and never returns `bearer_token`. Declaring `auth_scheme` removes the resulting perpetual diff.
  - FR: an explicit no-auth option for public MCP servers.
- **MCP through the gateway works.** `POST /ai-gateway/mcp-services/austin_choi_coding_agent_sandbox.cap_gateway.deepwiki` (SDK `api_client`, `Accept: application/json, text/event-stream`): `initialize` returns `DeepWiki 2.14.3`; `tools/list` returns `ask_wiki_question`, `read_wiki_contents`, `read_wiki_structure`. Without the `Accept` header, the gateway passes through DeepWiki's `406` (`upstream_status: 406`).
- **CI secret.** `cap-ci`'s 30-day OAuth secret (expires 2026-11-30) was minted straight into UC secret `cap_secrets.cap_ci_oauth` and never printed.
- **Coding-agent config.** Publishing needs a workspace admin (docs). The list response is `{"coding_agent_configs": [...]}`, and each config carries `name`, `default_agent`, `enabled_agents`, `mcp_servers`, `skills`, `smart_defaults`/`spend_tiers`, `spec_version` and `update_time` (`databricks/unity-gateway` `src/ucode/managed_config.py`, `databricks.py`, read through Glean on 2026-10-30). `default_models` takes `default_model` plus per-family `default_<family>_model` keys (server validation `default_.+_model`). The dev config is in `config/dev/coding-agent-config.json` (published below).

## Coding-agent config published by `cap-ci` (Terraform `restful_resource`)
- `databricks_group_member.ci_admin` added `cap-ci` to `admins` (Austin approved, 2026-10-30). Then `restful_resource.coding_agent_config` POSTed `config/dev/coding-agent-config.json` with `cap-ci`'s OAuth client credentials.
- The read-back (`GET /api/ai-gateway/v2/coding-agent-configs`) has `name: coding-agent-configs/8f39df7b-e4ef-492a-8e3f-23cecc391ae5`, `created_user_id: 72240050684137` (`cap-ci`) and `spec_version: 1`. The body matches the file.
- `name` carries the collection prefix, so `read_path = "$(path)/$base(body.name)"`. With `update_mask=*`, `merge_patch_disabled = true`, because a merge-patch body would clear omitted fields. `prevent_destroy`, because there's no documented DELETE.
- `terraform plan -detailed-exitcode` after apply: exit 0.

## CI rehearsal: Terraform as `cap-ci` only (M2M, no developer profile)
1. `current-user me` returned `cap-ci`. `cap-ci` minted its own Lakebase credential and connected as role `a2040092-…`.
2. First run: `pq: must be owner of table states`. The pg backend's setup DDL needs table ownership, and the state tables were Austin's. Fixed with `state-owner.sql`: a NOLOGIN `cap_tfstate_owner` owns the schema and table, with Austin and `cap-ci` as members. `ALTER SEQUENCE public.global_states_id_seq OWNER` fails (`permission denied for schema public`), so the role gets `USAGE, SELECT, UPDATE` on the sequence instead.
3. Second run: `Principal 'cap-ci' does not have USE CATALOG`. Workspace admin carries no UC privileges. Fixed with `databricks_grant.catalog_ci` (`USE_CATALOG`, `USE_SCHEMA`, `MANAGE`; Austin approved).
4. Third run: `No changes`, exit 0. The developer's plan is also still exit 0.

## First GitHub run (PR #1): blocked by the workspace IP access list
- Run `41180641711` (`ubuntu-latest`) failed fast at `databricks current-user me`, as designed: `Source IP address: 172.183.133.246 is blocked by Databricks IP ACL for workspace: 7474652013941669`.
- The workspace's only list is `fevm-managed-allowlist-DoNotModify` (ALLOW, 381 entries, FE-managed; not modified). GitHub-hosted runner IPs aren't static. M0's single dais-demo sample happened to be admitted.
- Austin chose a self-hosted runner on the laptop (2026-10-31). From a Colima container, the workspace (401, auth required, not IP-blocked), `api.github.com` and `registry.terraform.io` are all reachable; only Docker Hub is TLS-inspected. `ghcr.io/actions/actions-runner:2.338.2` pulls and has docker, jq, sudo and curl. dflook's base image, pre-loaded with crane, is used by `docker build` without a pull.
- The workflow now uses `runs-on: [self-hosted, cap-dev]`. Setup is in the README.

## PR plan comment and apply on merge (PR #1, self-hosted runner)
- Runner `cap-dev-laptop` (`ghcr.io/actions/actions-runner:2.338.2` in Colima; labels `self-hosted, Linux, ARM64, cap-dev`).
- Run `41181180399`, attempt 1: dflook's image build failed at `pip install`, because laptop policy maps `pypi.org` to `127.0.0.1`. Austin layered the corporate mirror (`pypi-proxy.dev.databricks.com`) onto the pre-loaded dflook base as `/etc/pip.conf` (README).
- Attempt 2: every step green. dflook posted the plan comment on PR #1: "No changes. Your infrastructure matches the configuration." Run `41181759126` (commit `30e2eb6`) gave the same.
- Merged as `7e6dabc`. Push run `41181834052`: "Apply the approved plan" ran `Apply complete! Resources: 0 added, 0 changed, 0 destroyed.` A local plan afterwards exits 0.

## Exit checks: model-change PR and revert PR (2026-10-31)
- **PR #2** changed `default_model` from `coding_default` to `coding_fast`. Its plan comment showed the single in-place update. Merged as `758ff82`, but dflook **refused to apply** (run `41228826107`, "Plan differences"). Two problems surfaced:
  1. The API stamps every read with `retrieved_time`, so the resource's computed `output` changed between the PR plan and the apply plan. Fix: `output_attrs = ["name", "spec_version"]`.
  2. `update_mask=*`, from the original design, is rejected: `INVALID_PARAMETER_VALUE: update_mask contains unsupported paths (*); use only these fields: default_agent, enabled_agents, mcp_servers, skills, smart_defaults`. Fix: list all five, which keeps full-replace semantics.
- **Transition.** The old state still held the volatile `output`, so no PR plan could match its apply plan. PR #2's merged change plus both fixes were applied once from the laptop as `cap-ci` (`0 added, 1 changed`). Afterwards two plans a minute apart were identical, and `plan -detailed-exitcode` exited 0.
- **PR #3** (the fixes): the plan comment showed "No changes". Merged; apply run `41229367394` was 0/0/0.
- **PR #4** (revert to `coding_default`): the plan comment showed one in-place update. Merged; apply run `41229569307` gave `Modifications complete … Apply complete! Resources: 0 added, 1 changed, 0 destroyed`. That was the first real change applied by CI through dflook's approved-plan check.
  - The published config read back `default_model = coding_default`, `updated_user_id = 72240050684137` (`cap-ci`), at 18:29:06Z.
  - The next plan was empty (exit 0).

## Audit (`system.access.audit`)
- Around the config create (06:44:45Z), the only events are `cap-ci`'s auth events (`workspaceInHouseOAuthClientAuthentication`, `mintOAuthToken`, `oidcTokenAuthorization`) and the server's checks of the referenced services: `unityCatalog getModelService` ×2 and `getMcpService`, all **403**, because `cap-ci` had no catalog privileges yet. **There is no coding-agent-config action of its own.**
- The publish succeeded despite those 403s, so the server doesn't require the publisher to see the services it references.
- The GitHub-hosted runner's rejection shows as `accounts IpAccessDenied`.
- The audit table lagged about 3 hours (newest event 15:36Z at 18:30Z). The 18:24Z and 18:29Z updates need a recheck. Until then, Git history (PRs #1–#4) plus Terraform state is the change audit trail.

## Open
- Recheck `system.access.audit` for the 18:24Z and 18:29Z config updates once audit delivery catches up.
- The probe SP's own calls (positive, 403 when ungranted, 429 at 1 QPM) are step 5.
