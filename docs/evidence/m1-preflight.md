# Evidence: M1 pre-flight on `coding-agent-platform-sandbox` (2026-10-30)

Workspace `7474652013941669`, host `fe-sandbox-serverless-sandbox-q5b80g`. All reads; nothing was changed for this check.

## Previews (`databricks workspace-settings-v2 get-public-workspace-setting <key>`)
| Setting key | Explicit | Effective |
|---|---|---|
| `unity_gateway_managed_config` | default | true |
| `genie_uc_skills` (UC skills) | true | true |
| `omnigents` | true | true |
| `unity_ai_gateway_service_policies` | default | true |
| `ai_gateway_ga_ws` | default | true |
| `agent_monitoring` | true | true |
| `governed_vibe_coding` | true | true |
| `enforce_ai_gateway_v3_only` | default | false |

Everything the plan needs is on. UC skills, Omnigent, agent monitoring and governed vibe coding were off at the first read on 2026-10-30; Austin enabled them later that day.

## Gateway state
- `GET /api/ai-gateway/v2/coding-agent-configs` returns `{}`: no published config.
- `GET /api/ai-gateway/v2/tracing-config/workspace/7474652013941669` returns `enabled: false`, prefix `unity_gateway`, `inherited: false`.

## Pre-flight items
| Item | Result |
|---|---|
| Workspace expiry | **Dropped** (Austin, 2026-10-30). This is an FE Vending Machine workspace (metastore `metastore_aws_us_east_2_vending_machine`). |
| Catalog storage vs. default storage | The catalog is a managed `ISOLATED` catalog whose storage root is on the Databricks-managed `s3://dbstorage-prod-01zhx/...` bucket. The metastore has no storage root. **This doesn't block MLflow:** the spike's UC trace location in `cap_traces` (experiment `3595307288886420`) already receives spans (see `m1-harbor-on-databricks.md`). |
| Skills schema managed storage | **OK.** `create-skill` in `cap_skills_beta` provisioned managed storage on this catalog's storage. The probe skill was deleted (see `m1-core-bundle.md`). |
| Coding-agent config agent enum, server side | **No read-only path found.** The enum isn't in the public docs (they show only `CODING_AGENT_CLAUDE_CODE`), `databricks-sdk-py@2622840`, `databricks-sdk-go@d675a58` or `terraform-provider-databricks@9cc7435`. The client maps six values (`databricks/unity-gateway` `src/ucode/managed_config.py` `AGENT_ENUM_TO_TOOL`): `CLAUDE_CODE`, `CODEX`, `GEMINI`, `COPILOT`, `PI`, `OPENCODE`. Checked at publish time in step 3, which is an allowed action. |
| Usage rows carry usage-policy tags (gap 3) | **Not yet.** In the last 2 days, all 41 rows from this workspace (Claude Code via `system.ai.claude-haiku-5-5`) have empty `request_tags`. `service_tags`/`endpoint_tags` hold only system tags (`ai.model_creator`, `ai.model_family`), and `gateway_feature_results.service_policies` is empty. The table has the columns a policy would fill (`request_tags`, `service_tags`, `rate_limit_result.request_tag_key/value`, `service_policies`), so this gets re-checked once a group-scoped policy exists. |

## `system.ai_gateway.usage` columns relevant to the kit
`requester`, `requester_type`, `service_type`/`service_name`/`service_tags`, `request_tags`, `session_metadata` (`client_session_id`, `client_subagent_id`, `coding_agent`, `agent_version`, `surface`, `reasoning_effort`, `smart_router_name`), `mcp_metadata`, `auth_mode`, `model_provider_metadata.gateway_feature_results` (`rate_limit_result`, `service_policies`), `token_details`.
