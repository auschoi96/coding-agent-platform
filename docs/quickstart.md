# Quickstart: install the kit in your workspace

**Draft (2026-11-04): this order follows the kit's dependencies, but no one has run it end to end in a fresh workspace yet.** The first
clean-room install will correct it; until then, report anything that doesn't match.

This takes a workspace admin, a metastore admin for one grant, and whoever owns your CI. You end with: the org model services behind
Unity Gateway, the coding-agent config published, the policy tiers ready for your device management, usage dashboards and alerts, and
(optionally) the nightly eval canary. Developers then install `ug` and the managed files on their machines (step 8).

Read `docs/prerequisites.md` first: it lists what your account, workspace and network need, and which items are optional. Then run its
pre-flight checks (read-only), which find a missing preview, model, Lakebase or Sandboxes before anything is created.

## 0. Choose your values
Write these down; every later step uses them.

| Value | Example | Used by |
|---|---|---|
| Environment name `<env>` | `prod` | `config/<env>/`, `infra/terraform/workspace/env/<env>.tfvars`, your bundle target |
| Workspace URL and ID, account ID | `https://<workspace>.cloud.databricks.com`, `1234567890123456` | Terraform, bundles, CI, clients |
| Kit catalog (existing, with managed storage, holding nothing else) | `coding_agents` | every layer: the kit creates its `cap_*` schemas in it |
| A SQL warehouse for the T0 views and dashboard | any serverless warehouse ID | Terraform `warehouse_id`, `bundles/telemetry` |
| Kit folder | `/Workspace/Shared/cap-kit` | all bundles (`kit_folder`): bundle state, files and experiments. Pin it; changing it later moves or re-creates kit objects |
| Developers: who may call the org model services | an account group, e.g. `coding-agent-users` | Terraform `model_service_users` |
| Alert email, eval reviewers | `ai-platform@example.com` | `bundles/telemetry`, `bundles/evals` |

## 1. Create the kit's service principals (workspace admin)
The kit doesn't create its own identities: `cap-ci` deploys everything, so it has to exist first, and the first deploy refers to the
others (`infra/terraform/workspace/README.md`, "Bootstrap").

```bash
export DATABRICKS_CONFIG_PROFILE=<your admin profile>
for name in cap-ci cap-probe cap-eval; do databricks service-principals create --display-name $name; done
# Only if your eval tasks use custom images (evals/harbor/sandbox-image):
databricks service-principals create --display-name cap-image-publisher
databricks service-principals list --filter 'displayName sw "cap-"' -o json | jq -c '.[] | {displayName, applicationId, id}'
```

Note each `applicationId` (Terraform and the bundles use it) and `id` (the commands below). Then, still as an admin:
- **Add `cap-ci` to the workspace `admins` group.** It manages the other SPs' entitlements and rule sets and publishes the coding-agent
  config. Terraform keeps that membership afterwards (`databricks_group_member.ci_admin`).
- **Give `cap-ci` the kit catalog.** It creates the `cap_*` schemas and grants on the catalog:
  ```bash
  databricks grants update catalog <catalog> --json '{"changes": [{"principal": "<cap-ci application id>", "add": ["USE_CATALOG", "USE_SCHEMA", "CREATE_SCHEMA", "MANAGE"]}]}'
  ```
  Terraform keeps exactly these four afterwards (`databricks_grant.catalog_ci`). `MANAGE` lets `cap-ci` change any grant in the catalog,
  which is why the catalog should hold nothing else. Making `cap-ci` the catalog's owner works too, but you lose the owner's rights.
- **Metastore admin:** grant `cap-ci` `SELECT` on `system.ai_gateway` and `system.billing`, unless pre-flight check 8 printed `true` for
  both (account users can read them). The T0 views read them with their owner's rights.
- **Mint OAuth secrets** for `cap-ci` (deploys) and `cap-probe` (scheduled probes), straight into your CI's secret store, without printing
  them. With GitHub, for example:
  ```bash
  databricks service-principal-secrets-proxy create <cap-ci id> -o json | jq -r .secret | gh secret set DATABRICKS_CLIENT_SECRET
  databricks service-principal-secrets-proxy create <cap-probe id> -o json | jq -r .secret | gh secret set CAP_PROBE_CLIENT_SECRET
  ```
  Without CI yet, keep `cap-ci`'s secret in a password manager instead: step 3 reads it from the terminal. Secrets expire (the kit's own
  last 30 days). Section 9 covers rotation.

## 2. Put your values in the repo
- **Terraform:** copy `infra/terraform/workspace/env/dev.tfvars` to `env/<env>.tfvars` and replace every value (catalog, `environment`,
  workspace and account IDs, warehouse, host, the SP application IDs, deployers, readers and `model_service_users`). Leave
  `image_publisher_client_id` out if you skipped that SP.
- **Config and the developers' managed files:** copy the `dev` folders and swap in your catalog, host and kit folder. From the repo root,
  in bash or zsh:
  ```bash
  KIT_ENV=<env> KIT_CATALOG=<kit catalog> KIT_HOST=https://<workspace>.cloud.databricks.com KIT_FOLDER=/Workspace/Shared/cap-kit
  for d in config policies/claude policies/claude/tracing policies/codex; do
    cp -R $d/dev $d/$KIT_ENV
    find $d/$KIT_ENV -type f -exec perl -pi -e "s#austin_choi_coding_agent_sandbox#$KIT_CATALOG#g; s#https://fe-sandbox-serverless-sandbox-q5b80g.cloud.databricks.com#$KIT_HOST#g; s#/Users/a2040092-1d23-4dde-aa65-a4bfeb37f30b#${KIT_FOLDER#/Workspace}#g" {} +
  done
  grep -rnE 'austin_choi|fe-sandbox|a2040092' config/$KIT_ENV policies/claude/$KIT_ENV policies/claude/tracing/$KIT_ENV policies/codex/$KIT_ENV   # prints nothing
  ```
  Keep `config/<env>/kill-switch.json` with an empty list. The `policies/*/<env>/` files are what step 8 ships to developers' machines.
- **Bundles:** in `bundles/core`, `bundles/telemetry` and `bundles/evals`, `databricks.yml` has a `dev` target with the kit's own values. Copy
  its `workspace` and `variables` blocks to a target named `<env>` with your values (`workspace.host`, `kit_folder`, `catalog`, the SP
  application IDs, `warehouse_id`, `alert_email`, `integrity_reviewers`), and make it the default (`default: true`, removed from `dev`) or pass
  `-t <env>` everywhere. Don't copy `bundles/core`'s `resources` block under `dev`: it is a Lakebase role only the kit's own workspace needs.
  `eval_warehouse_id` is the `cap-evals` warehouse that `bundles/core` creates: fill it in after step 3.
- **CI** (your git provider's, so yours to adapt): the workflows under `.github/workflows/` carry the dev workspace's values in their
  `env:` blocks. Replace the host, `cap-ci`'s and `cap-probe`'s client IDs, the catalog in the probe model names (`MCP_PROBE_MODEL`,
  `ACCEPT_MODEL`), the Terraform state connection (`PG_CONN_STR`, after step 3), the registry and image schema (`sandbox-images.yml`), and
  the var file in `terraform-workspace.yml` (`env/<env>.tfvars`). If your workspace has an IP access list, hosted runners can't reach it:
  register a runner inside your network (the kit's dev workspace uses a self-hosted one; see `infra/terraform/workspace/README.md`).

## 3. Deploy `bundles/core` as `cap-ci`
Core creates the `cap_*` schemas, the three org model services (`coding_default`, `coding_fast`, `coding_codex`) with per-user rate limits,
the experiments, the `cap-evals` warehouse and the Lakebase project `cap-tfstate` that holds Terraform's state. Deploy it as `cap-ci`, so
`cap-ci` owns the services: a model service's owner can't be changed later (gap 46), and the service runs with its owner's rights.

From CI (merge to your default branch runs `.github/workflows/bundles.yml`), or once from an admin machine with `cap-ci`'s credentials in the
environment only:

```bash
unset DATABRICKS_CONFIG_PROFILE     # from step 1: it would point the CLI back at your own profile
export DATABRICKS_CONFIG_FILE=/dev/null DATABRICKS_HOST=<workspace URL> DATABRICKS_CLIENT_ID=<cap-ci application id>
read -rs DATABRICKS_CLIENT_SECRET && export DATABRICKS_CLIENT_SECRET     # paste; it isn't echoed
databricks current-user me -o json | jq -r .displayName     # cap-ci
cd bundles/core && databricks bundle validate --strict -t <env> && databricks bundle deploy -t <env>
```

Use a new terminal for this environment, so your own credentials stay out of it, and keep it open for steps 4 and 5.

Never deploy a bundle from a person's profile: bundle state is per deployer, and a later CI deploy would try to re-create everything.

## 4. Apply `infra/terraform/workspace` as `cap-ci`
It grants every kit principal its access (developers' `EXECUTE` on the org services from `model_service_users`), sets the SPs'
entitlements, publishes the coding-agent config and creates the T0 views and the eval results tables. Publishing replaces any coding-agent
config the workspace already has (pre-flight check 6). State goes to the `cap-tfstate` project from step 3; `cap-ci` created it, so its
Lakebase role already exists.

```bash
cd infra/terraform/workspace
EP=projects/cap-tfstate/branches/production/endpoints/primary
HOST=$(databricks postgres get-endpoint $EP -o json | jq -r .status.hosts.host)
export PGPASSWORD=$(databricks postgres generate-database-credential $EP -o json | jq -r .token)   # lasts 1 hour
export PG_CONN_STR="postgres://<cap-ci application id>@$HOST:5432/databricks_postgres?sslmode=verify-full"
export TF_VAR_ci_client_secret="$DATABRICKS_CLIENT_SECRET"
terraform init     # state schema cap_workspace_dev (versions.tf), in your own cap-tfstate project
terraform plan -var-file=env/<env>.tfvars -out=tfplan && terraform apply tfplan
terraform plan -var-file=env/<env>.tfvars -detailed-exitcode    # must exit 0
```

`state-owner.sql` is only needed if people besides `cap-ci` will run Terraform (README, "State"). After this, Terraform changes go through
your CI (`terraform-workspace.yml` applies only the plan a pull request approved).

## 5. Deploy `bundles/telemetry` and `bundles/evals` as `cap-ci`
Same environment as step 3. Telemetry reads the T0 views from step 4; evals needs the eval grants and `servicePrincipal.user` on `cap-eval`,
also from step 4.

```bash
for b in telemetry evals; do (cd bundles/$b && databricks bundle validate --strict -t <env> && databricks bundle deploy -t <env>); done
```

The eval layer is optional: skip `bundles/evals` if you don't want the canary. Its prerequisites (Databricks Sandboxes, and for custom
images Artifact Registry) are in `docs/prerequisites.md`.

## 6. Check it works
- **Gateway:** as a developer in `model_service_users`, `databricks api post /ai-gateway/anthropic/v1/messages --json '{"model": "<catalog>.cap_gateway.coding_fast",
  "max_tokens": 16, "messages": [{"role": "user", "content": "ping"}]}'` answers; the call shows in `system.ai_gateway.usage` about
  25 minutes later.
- **Probes and policy checks:** run `.github/workflows/probes.yml` and, on a pull request touching `policies/**`, `policy-accept.yml`.
- **Dashboards:** "Coding-agent gateway (T0)" (`bundles/telemetry`) fills from the usage table; "Coding-agent evals" fills after the first eval run.
- **Evals:** `cd bundles/evals && databricks bundle run cap_harbor_regression -t <env> --params attempts=1` (a few cents). The default
  suite's tasks use the kit's prebuilt images, which live in the dev workspace's registry: until you push your own (step 7), run your own
  tasks on default-image sandboxes instead (`docs/customer-tasks.md`, `--params suite=<your suite>`).
- **The nightly canary** (07:00 UTC) runs both product eval Jobs on their default suites, so until those images exist it fails every
  night and the eval alerts fire. Deploy `bundles/evals` with `--var canary_pause_status=PAUSED` until then, or change the Jobs' default
  `suite` to yours.

## 7. Optional: task images for the evals
`.github/workflows/sandbox-images.yml` builds the `-sandbox` images from the task images and pushes them as `cap-image-publisher`
(manual dispatch; `push=true` publishes). Registry versions can't be deleted, so push only images you've checked.

## 8. Developers' machines
- **Install the managed files with your device management** (macOS profile, or file management on Linux): copy `policies/claude/dev/` and
  `policies/codex/dev/` to `<env>` folders with your host and model service names, and ship them with the standard tier
  (`policies/claude/standard/`, `policies/codex/standard/`); the strict and tracing tiers are opt-in (`policies/claude/README.md`,
  `policies/codex/README.md`).
- **Pin versions:** `ug`, Claude Code and Codex at the versions in `docs/toolchain.md`.
- **Sign in:** people run `ug login`. Headless use needs a service principal and a bearer.
- `docs/admin-playbook.md` covers the rest: models, health, routine work and incidents.

## 9. Secrets and rotation
- SP OAuth secrets expire. Rotate each by minting a new one for the same SP and replacing it in your CI's secret store (step 1's command),
  then delete the old one (`databricks service-principal-secrets-proxy list/delete`). If you also keep copies elsewhere (the kit's own
  workspace keeps them in UC secrets), replace those too.
- Nothing else the kit deploys holds a long-lived credential: Jobs mint their own runtime tokens, and developers' `ug` sessions use OAuth.
- If an SP is deleted, create it again (step 1), put the new application ID in `env/<env>.tfvars` and the bundle targets, and redeploy in
  the order above. A deleted `cap-ci` also takes the model services' owner with it: re-create the services as the new `cap-ci` (gap 46).
  The new `cap-ci` didn't create `cap-tfstate`, so it has no Lakebase role there: an admin creates one (`databricks postgres create-role
  projects/cap-tfstate/branches/production --role-id cap-ci-2 --json '{"spec": {"identity_type": "SERVICE_PRINCIPAL", "postgres_role":
  "<new application id>", "auth_method": "LAKEBASE_OAUTH_V1", "membership_roles": ["DATABRICKS_SUPERUSER"]}}'`) and gives it ownership of
  the state tables the old one owned (`infra/terraform/workspace/state-owner.sql` shows how). Not yet tested outside the kit's own workspace.

## 10. Remove the kit
**Untested: the first clean-room install will check it.** Work backwards through the install, in step 3's `cap-ci` environment. A plain
destroy doesn't remove everything: Terraform protects the coding-agent config (there's no delete API, gap 1) and the four append-only eval
tables, and `bundles/core` protects the Terraform state project.

1. **Evals and telemetry:**
   ```bash
   for b in evals telemetry; do (cd bundles/$b && databricks bundle destroy -t <env> --auto-approve); done
   ```
2. **Terraform** (with `PGPASSWORD`, `PG_CONN_STR` and `TF_VAR_ci_client_secret` set as in step 4). Take the protected resources and
   `cap-ci`'s admin membership out of its state first: Terraform would otherwise refuse, or remove `cap-ci` from `admins` before it's done.
   ```bash
   cd infra/terraform/workspace
   terraform state rm restful_resource.coding_agent_config databricks_group_member.ci_admin databricks_sql_table.harbor_trials \
     databricks_sql_table.harbor_gate_results databricks_sql_table.harbor_integrity databricks_sql_table.harbor_quality
   terraform destroy -var-file=env/<env>.tfvars
   ```
   The coding-agent config stays published and points at services the next step deletes. Publish your previous one in its place, if you
   had one (pre-flight check 6).
3. **Core.** The state project is protected, so unbind it, destroy the rest, then delete the project (Terraform's state goes with it):
   ```bash
   cd bundles/core
   databricks bundle deployment unbind cap_tfstate_project -t <env>
   databricks bundle destroy -t <env> --auto-approve
   databricks postgres delete-project projects/cap-tfstate
   ```
   If a schema isn't empty (the eval tables from step 2 are still in `cap_evals`), the destroy stops there: delete that schema with
   `databricks schemas delete <catalog>.<schema> --force` and run the destroy again. The destroy also deletes the `harbor_runs` volume and
   every eval run in it.
4. **Admin**, with your own profile again: remove `cap-ci` from the `admins` group, take back its catalog privileges (step 1's `grants update`
   with `"remove"` in place of `"add"`) and the metastore grant, delete the kit folder (`databricks workspace delete <kit folder> --recursive`),
   delete the SPs (`databricks service-principals delete <id>`) and their secrets in your CI.
