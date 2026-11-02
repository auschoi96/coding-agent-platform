# Evidence: observability, what Databricks provides vs. what the kit builds (review, 2026-11-02)

Read-only. Sources:
- Public docs: [Observability](https://docs.databricks.com/aws/en/ai-gateway/observability),
  [Track model usage](https://docs.databricks.com/aws/en/ai-gateway/usage-tracking),
  [Analyze cost](https://docs.databricks.com/aws/en/ai-gateway/cost-observability),
  [Monitor coding agent activity](https://docs.databricks.com/aws/en/ai-gateway/coding-agent-observability),
  [Unified trace table](https://docs.databricks.com/aws/en/ai-gateway/unified-trace-table),
  [Coding agent configuration schema](https://docs.databricks.com/aws/en/ai-gateway/coding-agent-config-schema),
  [Manage budgets](https://docs.databricks.com/aws/en/ai-gateway/budgets),
  [Govern models and MCPs with GRANT policies](https://docs.databricks.com/aws/en/ai-gateway/govern-access-to-models-with-grant-policies).
- The dev workspace, read-only (`SHOW TABLES` in the system schemas, `lakeview list`).
- `terraform-provider-databricks` docs (`budget.md`, `policy_info.md`), `databricks/ucode` source.

## What Databricks already provides
| Capability | Detail | Who sets it up |
|---|---|---|
| **Usage dashboard** (Unity Gateway > Govern > Usage Dashboard) | Tabs: Overview, Spend (cost analysis, service-tag and request-tag views), Coding Agents (adoption, harness pairing, tokens and subagents per session, model usage, top sessions by estimated spend), MCPs, Skills, Performance (latency, time to first byte, output tokens per second, cache hits, errors, rate-limited calls), README. Reads `system.ai_gateway.usage` and `system.billing.usage`. Refreshes every 6 hours. Can be published so viewers don't need table access. | An account admin, from Govern > Create Usage Dashboard, at account or workspace scope. No API, Terraform or DAB resource is documented |
| **Governance Hub, AI page** | A consolidated overview of AI spend, for account and workspace admins | Account console Previews page (reported Beta) |
| **Per-service Metrics tab** | Built into each model and MCP service | Nothing to set up |
| **Inference tables** | Request and response payloads for a model service, into a UC table. 401, 403, 429 and 500 may not be logged | Per service |
| **Unified trace table** (Beta) | Gateway spans and client-side agent spans (Claude Code and Codex, through `ug`) in one UC table, OpenTelemetry format, MLflow-readable. Enabled per agent by `"tracing": {"enabled": true}` in the coding-agent config. Holds prompts and responses; only the creating metastore admin can read it until grants and an ABAC row filter are added. No retention unless set. Delivery is best-effort; 401, 403, 429 and 500 aren't guaranteed | Account admin turns on the "Enhanced Unity Gateway" preview; a metastore admin sets up the table in the UI (no API or Terraform documented) |
| **System tables** | `system.ai_gateway.usage` (38 columns: status, latency, TTFB, tokens, requester, `session_metadata` with agent, agent version and subagent), `system.ai_gateway.external_model_spend`, `system.billing.usage` with `usage_metadata.ai_gateway.*`, `system.access.audit` (MCP calls, skills), `system.alert.*` | Admin-only by default; grant to readers |
| **Budgets** | Monthly, per user and shared, with overrides; send an alert, block usage, or both. Spend alerts only | Account admin (`databricks_budget` in Terraform) |
| **`ug usage` / `ug status` / `ug doctor`** | `ug usage` shows a developer's limits. `ug doctor` checks local tools and auth; it has no gateway probe | Developer |

`system.ai_gateway` holds only `usage` and `external_model_spend`. Usage rows are "typically available within one hour"; the dev
workspace showed about 25–27 minutes.

## What the kit has built, against that
| Kit piece | Verdict | Why |
|---|---|---|
| T0 AI/BI dashboard (`bundles/telemetry`) | **Keep and finish (Austin, 2026-11-02).** The usage, cost and latency panels duplicate the built-in dashboard and are the stand-in until an account admin creates it. The new "Gateway health" page does not: it shows the alerts' own SLIs by the hour, failures by status code, and the agent and version mix | The built-in Overview, Coding Agents and Performance tabs cover requests, errors, latency, TTFB, tokens and agent mix. Only an account admin can create it, so it isn't available in dev. Neither it nor any internal tool found shows hourly failures by status or health per agent version |
| Views `gateway_daily`, `gateway_cost_daily` | **Keep while the dashboard keeps its usage and cost panels** | Built-in cost analysis uses the same billing fields; drop them with those panels |
| View `gateway_requests` | **Keep, thin** | It is the stable interface for the alerts, and its owner's rights let readers skip admin-level table access |
| SQL alerts: fast and slow success burn, TTFB, freshness, runaway | **Keep** | No managed gateway health alert, SLO, burn rate or anomaly detection was found for customers. Budget alerts are about spend only |
| SQL alert: probe absence | **Removed (Austin, 2026-11-02)** | It flapped whenever GitHub skipped the scheduled probes or the runner was offline, and it said nothing about the gateway. The freshness alert still fires when all traffic stops. After the removal nothing alerts on the kill switch's `404`s, which the usage table doesn't log |
| Synthetic probes (`probes.yml`) | **Keep** | No managed per-harness end-to-end check. Rejected requests (403, the kill switch's 404, 429) aren't reliably logged, so the usage table alone can't show them |
| Fault injection through bundle variables | **Keep** | Specific to testing the kit's own alerts |
| Spend limits (`infra/terraform/account`) | **Uses the product** (`databricks_budget`) | |
| Rate limits (`bundles/core`) | **Uses the product** | |
| Planned: client tracing through the MLflow Claude Code plugin | **Do both (Austin, 2026-11-02).** My recommendation had been to replace the plugin with `tracing.enabled` in the coding-agent config | The product path covers Claude Code and Codex and lands in one table, but needs the trace table to exist first. With both on, prompts are stored twice, so each must be switchable on its own. No guidance on running both was found internally |
| Planned: trace-confidentiality spike | **Keep, re-aimed** | The question is now the ABAC row filter on the unified trace table |
| Planned: AI contribution analytics | **Re-check before building** | The built-in Coding Agents tab already shows adoption, sessions and spend per agent |

## Gaps the managed offerings leave
- No gateway health alerts, SLOs or burn-rate alerts; budgets alert on spend only.
- Rejected requests (403, 401, 429, 500, budget blocks) aren't documented as logged in the usage or inference tables.
- No per-agent-version health or error view (the version is a column, not a dashboard panel).
- No synthetic probes.
- No API, Terraform or DAB resource for the usage dashboard or for the trace-table setup.
- Token counts are skipped for non-streaming responses over 1 MiB.

## What an adopter has to turn on
Account admin: create the usage dashboard, enable the "Enhanced Unity Gateway" preview (and, for external-model spend in budgets, the
"Include external model usage" Beta), create the budget. Metastore admin: grant read on the system tables, set up the trace table and its
row filter, and set a retention policy on it. Workspace admin: publish the coding-agent config with `tracing.enabled`. None of this can be
done in the dev workspace.

## What Isaac's own admins use (internal search, 2026-11-02)
Found by a research agent once the Glean, Slack and Confluence connections were restored. I did not re-open each source, and one
finding below is flagged as unverified. Sources are named by title, channel and month; ask for the thread if you need it.

| Question | Finding | Confidence |
|---|---|---|
| Usage dashboard for Isaac admins | An internal AI DevTools usage dashboard built on internal telemetry, not the gateway usage table. About 6 hours behind. Internal only | High that it exists, medium on how it is built (two internal sources name different repos) |
| Gateway health alerts and SLOs | The "Unity AI Gateway Alert Runbook" (owner: AI Governance) lists internal burn-rate alerts: 99.9% availability, a fast burn above 14.4 times, a slow burn near 6 times, and proxy transport errors above 1% for 10 minutes. Internal only; a customer deck says there is no Prometheus or Datadog scrape. So adopters get none of it, and the kit's alerts duplicate nothing they can have | High |
| Spend guard | A budget guard run by a separate on-call team. Internal only | High |
| Client tracing guidance | No recommendation found. The unified trace table (Beta) has captured `ug`-launched Claude Code and Codex since the September `ug` release. The MLflow Claude Code plugin is a separate path, and one thread says its traces don't show in the Unity Catalog UI. Nothing found on running both. A "Unified Tracing GA" target is Nov to Jan (a target, not a commitment) | High on the table, medium on the plugin thread (its diagnosis was AI-generated) |
| Trace table limits | One table per metastore. Traces from workspaces not bound to the destination catalog are dropped. The table is permanent once created and has no IaC. ABAC row filters apply only on `service_name`. Only metastore admins can read it by default. No retention policy, no Private Link, traces over 25 GB don't load. It stores request and response content. Delivery is best-effort for 401, 403, 429 and 500 | High |
| Usage dashboard API or Terraform | Nothing found. The GA "APIs, SDK, Terraform" row covers model services, providers and MCP services only. Account admins create the dashboard | High |
| Rejections in logs | Inference tables don't log 401, 403, 429 or 500 by design, and nothing over 10 MiB. Whether the usage table has 403 or 429 rows is not stated (the kit's own data says it doesn't, gap 32). A service-policy DENY on the newer gateway reportedly returns HTTP 200, and route-resolution failures are reportedly logged as 200 with only an `error_code` set | Medium. **The 200-with-`error_code` claim is unverified here: `system.ai_gateway.usage` in the dev workspace has no `error_code` column**, so a status-code SLI cannot see those failures and the kit cannot alert on them |

Not found anywhere: version-mix or per-agent-version health alerts, cost-anomaly checks, or an Opsie health task.

## Not verified
- Whether the pinned `ug` v0.2.1 exports traces end to end when `tracing.enabled` is set. It maps the flag (`managed_setup.py`), but
  the trace table doesn't exist in dev, and no minimum `ug` version for the tracing feature was found.
- The built-in dashboard itself: it can't be created here, so its panels are known only from the docs.
- Whether the policy-DENY and route-failure responses the research agent reports really come back as 200.
