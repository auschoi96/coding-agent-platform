# Evidence: M1 step 2, `bundles/core` deployed to `coding-agent-platform-sandbox` (2026-10-30)

Bundle `cap-core`, target `dev` (profile `coding-agent-platform-sandbox`), Databricks CLI v1.23.0. State lives in `/Workspace/Users/austin.choi@databricks.com/.bundle/cap-core/dev`.

## What it declares
| Resource | Object | Notes |
|---|---|---|
| `schemas.cap_gateway` | `austin_choi_coding_agent_sandbox.cap_gateway` | Org model services (MCP services later). Grants come from `var.gateway_schema_grants`. |
| `schemas.cap_obs` | `…cap_obs` | Usage views and alert sources (step 5) |
| `schemas.cap_traces` | `…cap_traces` | Existing schema, adopted with `bundle deployment bind`. The only change was its comment. |
| `schemas.cap_skills_beta`, `schemas.cap_skills_stable` | `…cap_skills_*` | UC skills channels (M3) |
| `model_services.coding_default` | `model-services/…cap_gateway.coding_default` | Primary `system.ai.databricks-claude-sonnet-5-5`, fallback `…-claude-sonnet-5`. `RATE_LIMIT_KEY_USER_DEFAULT` at 120 requests/minute. Grants come from `var.model_service_grants`. |
| `model_services.coding_fast` | `model-services/…cap_gateway.coding_fast` | Primary `…-claude-haiku-5-5`, fallback `…-claude-haiku-4-5`. Same limit and grants. |
| `experiments.cap_coding_agents` | `/Workspace/Users/austin.choi@databricks.com/cap-coding-agents` (`3612389134924679`) | `trace_location.uc_trace_location` = `cap_traces`, prefix `cap_agents`. The experiment now carries the `cap_traces.cap_agents_otel_{spans,logs,metrics,annotations}` destination tags. |

Bundles in CLI v1.23 support `model_services`, `mcp_services`, `model_provider_services` and `experiments.trace_location` (Private Preview), but not UC connections.

## Checks
- `bundle validate --strict`: OK.
- `bundle deploy`: 7 created, 1 changed.
- `bundle plan` right after: `0 to add, 0 to change, 0 to delete, 8 unchanged`.
- `get-model-service` read back the routing, fallback and rate limit as declared. `supported_api_types` = `mlflow/v1/chat/completions`, `mlflow/v1/responses`, `anthropic/v1/messages`, `cursor/v1/chat/completions`.
- Live calls: `POST /ai-gateway/anthropic/v1/messages` with model `austin_choi_coding_agent_sandbox.cap_gateway.coding_fast`, and again with `.coding_default`. Both returned `ok` (4 output tokens). The model name is the service's full UC name. The base URL comes from the Claude Code manual-setup docs (`https://<host>/ai-gateway/anthropic`).
- UC skill storage: `create-skill` in `cap_skills_beta` provisioned managed storage without error on the Databricks-managed catalog storage. The probe skill was deleted right after, and `list-skills` returns `[]`.

## Not in this step
- **MCP service.** It needs a UC connection (`connections/{catalog}.{schema}.{connection}`), which bundles can't declare. It moves to step 3 (Terraform), together with its connection.
- **Grants to SPs and groups.** The grant variables are empty until step 3 creates the probe, CI and eval SPs.
- **The 429 test at 1 QPM** is part of the probe work (step 5): a principal-scoped 1 request/minute limit on the probe SP.
- `cap_evals`, `cap_images` and `cap_secrets` were created by hand during the Harbor and image work. They aren't bundle-managed yet (planned: evals bundle, step 6).
