# Account layer: spend limits

Monthly spend limits for coding agents, enforced by Unity Gateway on the server. This is the account-level part of the kit's cost
controls. It is **plan/validate only** in the kit: creating a budget needs an account admin, and the dev workspace's operator isn't one,
so it has never been applied.

## Where each control lives
| Control | What it does | Where | Enforced |
|---|---|---|---|
| Access | `EXECUTE` on an org model service | `infra/terraform/workspace` (`databricks_grant`; the kill switch revokes it) | Server |
| Rate limits | Requests and tokens per minute, per service, user, SP or group; over the limit returns 429 | `bundles/core` (`rate_limits` on each model service) | Server |
| **Spend** | A monthly USD limit per user, with group overrides; blocks or emails when reached | **This module** | Server |
| Smart defaults | Pick a cheaper model for new launches as spend grows | Coding-agent config (`smart_defaults`) | Client only; restricts nothing |

Evidence and sources: `docs/evidence/m2-spend-and-model-policy.md`.

## What it creates
One `databricks_budget` (account provider, Public Preview) scoped to Unity Gateway (`BUDGET_RESOURCE_TYPE_UNITY_AI_GATEWAY`):
- a **per-user** limit (`per_user_monthly_usd`) that applies to every user in scope, with `BLOCK_USAGE` by default;
- **group overrides** (`group_overrides`): the limit for members of a named account group, up to 100;
- an optional **shared** limit (`shared_monthly_usd`) for all users together. It only emails, because blocking it would stop everyone;
- an optional filter to some workspaces (`workspace_ids`).

Behavior to know:
- Blocking is approximate: requests in flight finish, and a user can be blocked a little before the limit.
- A blocked user is unblocked at the monthly reset, or when an admin raises the limit.
- The response a blocked client sees (HTTP code, body) isn't documented. Don't build on it.
- Limits are monthly and in USD at list price. Daily limits, expiring overrides and self-service raises are reported as roadmap, not shipped.
- Spend on external models counts only with "Include external model usage" (Beta, enabled from the account Previews page).
- Budgets on Unity Gateway may need an account preview switched on. Not verified here; check the account console's Previews page.

## Use (an account admin)
```
databricks auth login --host https://accounts.cloud.databricks.com --account-id <account id>
cd infra/terraform/account
terraform init
terraform plan -var account_id=<account id> -var per_user_monthly_usd=200 \
  -var 'group_overrides={"power-users"=500}' -var 'alert_emails=["finops@example.com"]'
```
There is no backend: the layer is plan/validate only, so an adopter who applies it configures their own state. To adopt a budget that
exists already, import it with `<account id>|<budget_configuration_id>`.

## Wiring to the coding-agent config
The output `budget_configuration_id` is a UUID. It goes in `smart_defaults.budget_id` in `config/<environment>/coding-agent-config.json`,
with tiers authored the way `ug setup spend-tiers` writes them (`databricks/ucode` `managed_setup.py`). The kit doesn't set
`smart_defaults` yet: it changes which model new launches pick and needs a real budget to point at.

## Checks
- `terraform fmt -check`, `terraform validate` (CI: `.github/workflows/terraform-account.yml`).
- In a disposable source checkout, copy `tests/terraform/account` to `infra/terraform/account/tests`. From the account module,
  run `terraform init -backend=false -lockfile=readonly` and `terraform test`. The mock provider needs no account or credentials. It covers the blocking
  default, group overrides, the shared limit, the workspace filter, and the three refusals (no action, shared limit without email, zero
  limit). CI doesn't run it, because the dflook actions have no `terraform test`; run it locally before changing the module.
