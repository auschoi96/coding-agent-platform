# M0 evidence — dais-demo baseline (2026-10-30)

Workspace: `dais-demo` profile → `https://fevm-austin-choi-omni-agent.cloud.databricks.com` (AWS us-east-1, workspace id `7474647489683936`).

## Identity
- `databricks current-user me` → `austin.choi@databricks.com`, groups `admins`, `users` (workspace admin).
- Metastore `c0da88f1-c020-4992-b8c9-c828e556889d`, owner `metastore_admins` (shared FEVM metastore — not ours).
- No account-level profile in `~/.databrickscfg` → account layer is plan/validate only.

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
| `enforce_ai_gateway_v3_only` | default | unset |

No preview changes were needed.

## Gateway state
- `GET /api/ai-gateway/v2/coding-agent-configs` → `{}` (no published config).
- `GET /api/ai-gateway/v2/tracing-config/workspace/7474647489683936` → enabled, destination `uaigw_fe.uaigw_schema` (prefix `unity_gateway`), inherited from the shared metastore. **Do not modify.**
- `system.ai_gateway.usage` (warehouse `7d1d3dbb3ba65f2a`): 2,543,434 rows / 1,711 requesters in the last 7 days — account-wide, so kit queries must filter `workspace_id`.

## Network
- IP access lists enabled; one ALLOW list `fevm-managed-allowlist-DoNotModify` (381 entries). Do not modify. GitHub-hosted runner reachability is tested separately (see `m0-runner-reachability.md`).
