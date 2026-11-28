A Databricks workspace has at most one published coding-agent config (`/api/ai-gateway/v2/coding-agent-configs`) and the API has no delete endpoint. If a config is already published when `cap-deploy` runs `bootstrap`, Terraform's create of `restful_resource.coding_agent_config` fails.

Update `terraform_stage()` in `ops/cap_kit_ops/deploy.py`:
- In `bootstrap` mode (never in `plan` mode), after `terraform init` and before `terraform plan`, run an `import_config()` helper:
  - Call `databricks api get /api/ai-gateway/v2/coding-agent-configs -o json`. On non-zero exit, emit `terraform_config` (`ok=False`) and fail the stage.
  - If `coding_agent_configs` is empty, do nothing. If more than 1 is returned, refuse. Extract the trailing ID from `published[0]["name"]` (refuse if missing).
  - Run `terraform state list -no-color`; if `restful_resource.coding_agent_config` is already in state, do nothing.
  - Otherwise run `terraform import -input=false -no-color -lock-timeout=120s restful_resource.coding_agent_config '{"id": "/api/ai-gateway/v2/coding-agent-configs/<id>", "path": "/api/ai-gateway/v2/coding-agent-configs"}'` and emit `terraform_import` (`ok`, `address`, `id`). Never print the config body.
- In `bootstrap` mode's plan check, allow `restful_resource.coding_agent_config` to have action `"update"` (whether imported in this run or already in state from an earlier interrupted run), logging `terraform_config` (`replaces=...`, `imported_now=...`), while still refusing any other non-create/non-read action.
- Ensure apply runs when there are creates OR this config update (do not skip apply when only the config is updated), and allow the same `"update"` on `restful_resource.coding_agent_config` in the retry plan and retry apply.

The repository is in /app.
