# Evidence: how an admin sets model access, rate limits and spend limits (research, 2026-11-01)

Read-only. Sources:
- Public docs: [Model services](https://docs.databricks.com/aws/en/ai-gateway/model-services),
  [Govern model services](https://docs.databricks.com/aws/en/ai-gateway/govern-model-services),
  [Rate limits](https://docs.databricks.com/aws/en/ai-gateway/rate-limits),
  [Budgets](https://docs.databricks.com/aws/en/ai-gateway/budgets).
- `terraform-provider-databricks` `docs/resources/budget.md` (main, read 2026-11-01).
- `databricks/ucode@304e4a2` (`managed_budget.py`, `managed_wizard.py`, `managed_publish.py`) and the kit's pinned `unity-gateway@5f72236`
  (`ug` v0.2.1, local copy).
- The dev workspace, read-only (`GET /api/2.1/unity-catalog/model-services/<name>`, `databricks grants get-effective`).

## The controls, and where each is enforced
| Control | What it does | Enforced | How the kit sets it | State |
|---|---|---|---|---|
| **Access:** `EXECUTE` on a model service | Who may call the service. A UC grant on the `model_service` securable; the UI Permissions tab, the UC permissions API, `databricks grants`, Terraform and a DAB `grants` block set the same thing. | Server | `databricks_grant` per service (`infra/terraform/workspace`) | Done; the kill switch revokes it (`m2-kill-switch.md`) |
| **Rate limits** | QPM and TPM per service, a default per-user limit, per-user or per-SP limits, and group limits. At most 20 per service, 5 of them group limits. Over the limit returns 429. | Server | `rate_limits` on the service in `bundles/core` | Done: `coding_fast` has a per-user default and a per-SP limit |
| **Policies:** ABAC `GRANT` policies on `system.ai` | A policy grants `EXECUTE` on models, model services, provider services or MCP services whose governed tags match a condition (for example `access_status = approved`). Used together with removing the default schema-level `EXECUTE`. Doesn't cover UC functions such as AI Functions; those need direct grants. | Server | `databricks_policy_info` with `policy_type = POLICY_TYPE_GRANT` (provider 1.140.0, the kit's pin) plus tag assignments | Not built. Adopter step, needs `MANAGE` on `system.ai` and a metastore or account admin; can't be tried on the shared dev metastore |
| **Spend:** Unity Gateway budget | Monthly. Up to 4 shared thresholds, a per-user threshold, and up to 100 user or group overrides. Each threshold can send an alert, block usage, or both. Blocking is approximate: requests in flight finish. | Server (`managed_budget.py`: "Enforcement is entirely server-side — the gateway rejects over-budget requests") | `databricks_budget` with `resource_type = BUDGET_RESOURCE_TYPE_UNITY_AI_GATEWAY` and `principal_overrides`; **account-level provider only**; Public Preview | Not built. Account layer: plan/validate only |
| **Smart defaults:** `smart_defaults` tiers | Pick a cheaper agent or model for a new launch as spend grows. | Client only. `ug` replaces the default model with a server recommendation (`managed_resolve.py`); it restricts nothing. | `smart_defaults` is already in the config PATCH mask | Not set |
| **Service policies** | Guardrails, logging and similar on a service | Server | Not looked at | Not set |

- The budget Terraform examples include Genie spend ("Databricks products that may use Unity AI Gateway endpoints, such as Databricks
  Genie"), and a budget can be limited to one product by tag.
- The budgets page doesn't give a currency, an HTTP code for a block, or an API; the Terraform examples use `LIST_PRICE_DOLLARS_USD`.
- A user whose budget is exhausted sees that, and access resumes at the reset or when an admin raises the threshold.

## What is not there
- **The coding-agent config itself doesn't enforce models.** Its `model_services` and `default_models` are applied by `ug` on the client.
  The server limits models through `EXECUTE`, and on `system.ai` that is open by default ("all account users have `EXECUTE` on
  `system.ai`", Govern model services). Seen in dev: `cap-probe` called `system.ai.claude-haiku-5-5` and got 200 (`m4-omnigent.md`).
- **The documented server-side fix is ABAC `GRANT` policies** ([Govern models and MCPs with GRANT policies](https://docs.databricks.com/aws/en/ai-gateway/govern-access-to-models-with-grant-policies)):
  create one policy per securable type, matched on governed tags, then "remove the default schema-level `EXECUTE` grant". The page warns
  that removal "affects every account user and every executable asset in `system.ai`" and that a direct or inherited grant can still
  allow an untagged service. It gives SQL only (`CREATE POLICY … GRANT EXECUTE`, on Runtime 18 LTS or above), no API or Terraform
  example, and states no preview status. The kit's Terraform provider pin does support it (`databricks_policy_info`).
- **The system-provided services can't be tuned in the gateway as far as visible.** `system.ai.claude-haiku-5-5` has only a `routing`
  block (no `rate_limits`), a Databricks-internal owner and no direct grants; its access comes from the schema. The rate-limits and
  model-services pages don't say whether system services can be edited.
- **A deny can't narrow `EXECUTE`** (`m2-kill-switch.md`), so a grant inherited from the schema can't be taken away on one service.

## What revoking schema-level `EXECUTE` on `system.ai` also affects
- The org services keep working only if their owner (`cap-ci`) holds `EXECUTE` on every backing model (definer's rights): six models,
  primaries and fallbacks (`claude-sonnet-5-5`, `claude-sonnet-5`, `claude-haiku-5-5`, `claude-haiku-4-5`, `gpt-6-1-sol`, `gpt-6-sol`).
- **The Genie One MCP service (`system.ai.genie_one_mcp`) is in the same schema.** The kit's probes call it as `cap-probe`, which has no
  kit grant on `system.ai`, so they work today only through the default. After a revoke, the user group needs `EXECUTE` on that service
  (and on any other `system.ai` service the adopter wants to keep).
- Anything else that calls `system.ai` models for a user is affected the same way. Not enumerated.

## Admin authoring in `ug` / `ucode`
- `databricks/ucode@304e4a2` has `ug setup` (an interactive wizard, with `setup mcps`, `skills` and `spend-tiers`) and `ug publish`
  (publishes the local manifest or a file from `ug export`).
- The kit's pinned `unity-gateway@5f72236` (`ug` v0.2.1) has neither. It can read the config (`ug export`), not publish it.
- The kit's Terraform PATCH of the coding-agent config (`restful_resource`) is the declarative equivalent of `ug publish`. The wizard is
  interactive, so the kit doesn't use it.
- `budget_id` in `smart_defaults` must be the UUID of an existing budget, so the budget has to exist before the config references it.

## Not checked
- The HTTP code and body for a blocked user (undocumented).
- Daily per-user budgets and expiring overrides: reported as roadmap, not shipped. The `ug usage` docs say each limit is "daily or monthly", which conflicts; the budgets page and the Terraform resource list only `MONTH`.
- Whether a budget can be applied and read in the dev workspace: it needs an account admin, which Austin isn't.
