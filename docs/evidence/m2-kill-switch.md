# Evidence: M2 step 3, the server-side kill switch (2026-11-01)

## Premise check: why the kill revokes grants instead of using a DENY policy
- **The plan's first design was a UC DENY policy on schema `cap_gateway` for `MODEL_SERVICE`.** It came from the Terraform provider:
  `databricks_policy_info` (`databricks/databricks` 1.140.0) accepts `POLICY_TYPE_DENY` and lists `MODEL_SERVICE`, `MCP_SERVICE` and
  `SKILL` under `for_securable_type`. The CLI's `policies create-policy` (v1.23.0) lists the same values.
  - That list is the generic securable-type enum, the same for `on_securable_type`. Of that list, the provider page itself allows only
    `CATALOG`, `SCHEMA` and `TABLE` for `on_securable_type`. So the enum doesn't show what DENY supports.
- **Databricks docs (read 2026-11-01):**
  - [ABAC DENY policies (Beta)](https://docs.databricks.com/aws/en/data-governance/unity-catalog/abac/deny-policies): "DENY policies
    support one privilege, `MANAGE_ACCESS_CONTROL`". `FOR` types are catalog, schema, table, volume, function, model and secret.
  - [ABAC GRANT policies](https://docs.databricks.com/aws/en/data-governance/unity-catalog/abac/grant-policies): GRANT policies do
    cover model, model provider and MCP services (GA), with `EXECUTE`. But effective privileges are "the union of direct grants and
    applicable GRANT policies", so a GRANT policy adds access and can't take it away.
  - [Discover and govern access to model services](https://docs.databricks.com/aws/en/ai-gateway/govern-model-services): the only
    documented way to block a model service is removing access ("revoke"). "Privilege and service policy changes can take a few
    minutes to propagate on query requests."
- **Not checked against the API.** Auto mode refused a one-call create of a DENY `EXECUTE` policy for `cap-image-publisher` (which has no
  access) as a protected-scope write. Austin chose grant revoke instead (2026-11-01).

## Design
- **Kill switch:** `config/<environment>/kill-switch.json` lists `killed_model_services`. `infra/terraform/workspace` drops every
  `EXECUTE` grant it manages on those services (`local.live_model_services`). An admin kills or restores a service with a one-line PR.
- **Typo guard:** the `killed_model_services` output has a precondition, so a name that isn't one of the module's services fails the plan
  rather than leaving the service live.
- **Who keeps access:** the service owner, metastore admins, and grants made outside the module (`databricks_grant` is authoritative only
  for its own principal).
  - On 2026-11-01 the only `EXECUTE` grants on `coding_default` and `coding_fast` are the module's (`cap-probe`, `cap-eval`).
  - No `EXECUTE` is inherited from the catalog or schema. `account users` has catalog `BROWSE` only.
  - Schema `cap_gateway` is owned by the developer.
- **MCP:** `system.ai.genie_one_mcp` is in `system.ai`, which the kit doesn't grant on. Its kill is removing it from the coding-agent
  config's `mcp_servers`. `ug` removes servers the config no longer lists when it next reconciles (`unity-gateway@5f72236`
  `agents/claude.py` L1048–1067, L1118–1130). Timing on real clients is an M3 check.

## Plans (as `cap-ci`, `~/.cap-dev/scripts/tfw-ci.sh plan`)
- `killed_model_services: []`: no resource changes, only `+ killed_model_services = []` under outputs.
- `["coding_fsat"]` (typo): `Error: Module output value precondition failed … kill-switch.json names a model service this module doesn't
  grant on`.
- `["coding_fast"]`: `databricks_grant.model_service_eval["coding_fast"]` and `model_service_probe["coding_fast"]` will be destroyed;
  `Plan: 0 to add, 0 to change, 2 to destroy`.

## Fault injection (as `cap-probe`)
Only `cap-probe` calls `coding_fast`; `cap-eval` trials use `coding_default` for every model alias. Polled with
`~/.cap-dev/scripts/gateway_as_sp.py probe …coding_fast,…coding_default 120 10` (one call to each service every 10 s; `coding_default`
is the control).

### Kill (PR #20, merged 04:10:20 UTC)
- CI run `41272029217` applied the approved plan as `cap-ci`: step "Apply the approved plan" ran 04:10:46–04:11:08 and destroyed the two
  `coding_fast` grants. Afterwards `databricks grants get model_service …coding_fast` returned `{}`.
- **What the caller sees is `404`, not `403`:** `NOT_FOUND … 'austin_choi_coding_agent_sandbox.cap_gateway.coding_fast' does not exist.`
  Without `EXECUTE`, the service is invisible to the caller.
- **Timing** (polls every ~11 s):

  | Round | Time (UTC) | `coding_fast` | `coding_default` (control) |
  |---|---|---|---|
  | 1–6 | 04:10:04–04:11:07 | 200 | 200 |
  | 7 | 04:11:19 | 404 | 200 |
  | 8 | 04:11:31 | 200 | 200 |
  | 9–19 | 04:11:43–04:13:37 | 404 | 200 |

  The first refusal came 11 s after the apply step ended and every call was refused from 35 s on. The one `200` in round 8 fits
  Databricks' "can take a few minutes to propagate". The control service answered all 19 rounds.
