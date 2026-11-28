A Databricks workspace has at most one published coding-agent config (`/api/ai-gateway/v2/coding-agent-configs`) and the API has no delete endpoint. If a config is already published when `cap-deploy` runs `bootstrap`, Terraform's create of `restful_resource.coding_agent_config` fails.

Update `ops/cap_kit_ops/deploy.py` so `bootstrap` mode handles a pre-existing published coding-agent config cleanly:
- After `terraform init` and before `terraform plan`, check whether a coding-agent config is already published in the workspace. If one exists and `restful_resource.coding_agent_config` is not yet in Terraform state, import it before planning.
- Allow `restful_resource.coding_agent_config` to have action `"update"` in `bootstrap` mode's initial plan and retry plan (whether imported in this run or already in state from an earlier interrupted run), while still refusing any other unexpected action.
- Run `terraform apply` (and retry apply) when there are creates OR this config update — do not skip apply when only the coding-agent config is being updated.

## Interface
- **Import commands, order, and refusals (`ops/cap_kit_ops/deploy.py`):**
  - Run only in `bootstrap` mode (never `plan` mode); when importing, run in exact order `terraform init` -> `terraform state list` -> `terraform import` -> `terraform plan`.
  - Check published configs via `databricks api get /api/ai-gateway/v2/coding-agent-configs ...` (with `/api/ai-gateway/v2/coding-agent-configs` at argv index 3). On non-zero exit, fail the `terraform` stage before `terraform plan`.
  - If `coding_agent_configs` is empty, skip `terraform state list` and `terraform import`.
  - Refuse with `SystemExit` containing `"<N> coding-agent configs are published"` when more than one config is returned, or `"has no name to import it by"` when the config lacks a usable `name`.
  - Check existing state via `terraform state list ...` (`["state", "list"]` at argv indices 1–2). If `restful_resource.coding_agent_config` is not in state, run:
    `terraform import -input=false ... restful_resource.coding_agent_config '{"id": "/api/ai-gateway/v2/coding-agent-configs/<id>", "path": "/api/ai-gateway/v2/coding-agent-configs"}'`
    with `"-input=false"` at argv index 2 and those exact last two arguments (`"id"` before `"path"`, standard JSON spacing).
  - Pass the same `TF_VAR_ci_token` and Lakebase `PGPASSWORD` env vars to `terraform import`; on failure, stop the `terraform` stage (`"failed": "terraform"`) before `terraform plan` without printing any credential.
- **Structured JSON log fields:**
  - Import event: `"step": "terraform_import"`, `"id": "<config-id>"` (trailing ID from `name`); never log other config fields.
  - Config-replacement event when `restful_resource.coding_agent_config` is updated: include adjacent JSON fields `"replaces": "the published coding-agent config with the kit's", "imported_now": true` (imported in this run) or `false` (already in state).
- **Plan/retry refusals (`SystemExit`):**
  - Initial plan unexpected action: `"Unexpected: <action> <address>. All of them: <action> <address>."` (still refusing `delete` on `restful_resource.coding_agent_config` and any non-create/non-read on other addresses).
  - Retry plan unexpected action: `"the retry's plan does more than create what the first plan created: <action> <address>"`.

The repository is in /app.
