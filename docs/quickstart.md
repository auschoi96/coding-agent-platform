# Quickstart: install the kit in your workspace

**Draft (2026-11-04): this order follows the kit's dependencies, but no one has run it end to end in a fresh workspace yet.** The first
clean-room install will correct it; until then, report anything that doesn't match.

This takes a workspace admin, a metastore admin for one grant (often not needed, see step 1), and whoever owns your CI. You end with: the
org model services behind Unity Gateway, the coding-agent config published, the policy tiers ready for your device management, usage
dashboards and alerts, and (optionally) the eval Jobs. Developers then install `ug` and the managed files on their machines (step 8).

**You need** on the machine you install from: a clone of this repository, the Databricks CLI 1.23 or later (`databricks version`),
Terraform 1.17.x, `jq`, `perl` and bash or zsh; and a CLI profile that signs you in to the workspace as an admin
(`databricks auth login --host <workspace URL> --profile <name>`). `docs/prerequisites.md` lists what the account, workspace and network
need. Run every command below from the repository's root folder.

## 0. Write down your values
Every later step reads them from one file, outside the repository (it holds no secrets). Create `~/cap-values.sh`:

```bash
export KIT_ENV=prod                                       # a name for this installation (lowercase, no spaces)
export KIT_HOST=https://<workspace>.cloud.databricks.com   # your workspace URL, no trailing slash
export KIT_PROFILE=<your admin CLI profile>
export KIT_CATALOG=<kit catalog>                          # existing, with managed storage, ideally holding nothing else
export KIT_FOLDER=/Workspace/Shared/cap-kit               # bundle state, files and experiments; never change it later
export KIT_WAREHOUSE_ID=<SQL warehouse ID>                # runs the usage views, dashboard and alerts (lookup below)
export KIT_WORKSPACE_ID=<workspace ID>                    # lookup below
export KIT_ACCOUNT_ID=<account ID>                        # lookup below
export KIT_ADMIN_EMAIL=<you@example.com>                  # gets the alerts, reads the dashboards, reviews flagged eval trials
export KIT_DEVELOPERS=<an account group or a user's email> # may call the org model services; include yourself to test them
```

Then load it and look up the three IDs:

```bash
source ~/cap-values.sh && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE
databricks metastores current -o json | jq -r .workspace_id                 # workspace ID
databricks warehouses list -o json | jq -c '.[] | {id, name}'               # pick a warehouse
databricks api post /api/2.0/sql/statements -o json --json "{\"warehouse_id\": \"$KIT_WAREHOUSE_ID\", \"statement\": \"SELECT account_id FROM system.billing.usage LIMIT 1\", \"wait_timeout\": \"30s\"}" | jq -r '.result.data_array[0][0]'   # account ID
```

The account ID query needs the warehouse ID filled in first, and read access to `system.billing` (pre-flight check 8). If it prints
`null`, the account console shows the ID under your user menu. Edit the file, then `source ~/cap-values.sh` again.

**Then run the pre-flight checks** in `docs/prerequisites.md` in the same terminal. They are read-only and find a missing preview,
model, Lakebase or Sandboxes before anything is created.

## 1. Create the kit's service principals (workspace admin)
The kit doesn't create its own identities: `cap-ci` deploys everything, so it has to exist first, and the first deploy refers to the
others (`infra/terraform/workspace/README.md`, "Bootstrap"). In the terminal from step 0:

```bash
for name in cap-ci cap-probe cap-eval; do databricks service-principals create --display-name $name; done
```

Run it once: a second run creates a second SP of each name. Add `cap-image-publisher` the same way only if you will build your own eval
task images (step 7). Then append their IDs to your values file and load it again:

```bash
databricks service-principals list --filter 'displayName sw "cap-"' -o json \
  | jq -r '.[] | (.displayName | ascii_upcase | gsub("-"; "_")) as $n | "export \($n)_APP_ID=\(.applicationId) \($n)_ID=\(.id)"' >> ~/cap-values.sh
source ~/cap-values.sh && tail -4 ~/cap-values.sh     # one line each for cap-ci, cap-probe, cap-eval
```

Still as an admin:
- **Add `cap-ci` to the workspace `admins` group** (Settings > Identity and access > Groups > `admins` > Add members). It manages the other
  SPs' entitlements and publishes the coding-agent config. Terraform keeps that membership afterwards (`databricks_group_member.ci_admin`).
- **Give `cap-ci` the kit catalog.** It creates the `cap_*` schemas and grants on the catalog:
  ```bash
  databricks grants update catalog $KIT_CATALOG --json "{\"changes\": [{\"principal\": \"$CAP_CI_APP_ID\", \"add\": [\"USE_CATALOG\", \"USE_SCHEMA\", \"CREATE_SCHEMA\", \"MANAGE\"]}]}"
  ```
  Terraform keeps exactly these four afterwards (`databricks_grant.catalog_ci`). `MANAGE` lets `cap-ci` change any grant in the catalog,
  which is why the catalog should hold nothing else. Making `cap-ci` the catalog's owner works too, but you lose the owner's rights.
- **`cap-ci` reads `system.ai_gateway` and `system.billing`.** If pre-flight check 8 printed `true` for both, account users can already
  read them and there is nothing to do. Otherwise a metastore admin runs, for each of the two schemas:
  ```bash
  databricks grants update schema system.ai_gateway --json "{\"changes\": [{\"principal\": \"$CAP_CI_APP_ID\", \"add\": [\"USE_SCHEMA\", \"SELECT\"]}]}"
  ```
- **Mint an OAuth secret for `cap-ci`.** It deploys everything in steps 3 to 5. The secret is shown only once and expires; keep it in your
  password manager or your CI's secret store, never in the repository:
  ```bash
  databricks service-principal-secrets-proxy create $CAP_CI_ID -o json | jq -r .secret | pbcopy    # macOS: now on the clipboard
  ```
  On Linux, pipe to `xclip -selection clipboard` instead. With GitHub Actions, pipe to `gh secret set DATABRICKS_CLIENT_SECRET`; do the same
  for `cap-probe` (`$CAP_PROBE_ID`, `gh secret set CAP_PROBE_CLIENT_SECRET`) when you set up the scheduled probes. Section 9 covers rotation.

## 2. Put your values in the repository
Work on a branch of your clone. In the terminal from step 0 (it has your values loaded):

```bash
# Terraform's values for this installation.
cat > infra/terraform/workspace/env/$KIT_ENV.tfvars <<EOF
catalog             = "$KIT_CATALOG"
environment         = "$KIT_ENV"
workspace_id        = "$KIT_WORKSPACE_ID"
account_id          = "$KIT_ACCOUNT_ID"
workspace_host      = "$KIT_HOST"
warehouse_id        = "$KIT_WAREHOUSE_ID"
ci_client_id        = "$CAP_CI_APP_ID"
probe_client_id     = "$CAP_PROBE_APP_ID"
eval_client_id      = "$CAP_EVAL_APP_ID"
eval_job_deployers  = []
obs_readers         = ["$KIT_ADMIN_EMAIL"]
eval_readers        = ["$KIT_ADMIN_EMAIL"]
model_service_users = ["$KIT_DEVELOPERS"]
EOF
```

If you created `cap-image-publisher`, add `image_publisher_client_id = "<its application ID>"` to that file. Then the coding-agent config
and the developers' managed files: copy the kit's `dev` folders and swap in your catalog, host and kit folder.

```bash
for d in config policies/claude policies/claude/tracing policies/codex; do
  cp -R $d/dev $d/$KIT_ENV
  find $d/$KIT_ENV -type f -exec perl -pi -e "s#austin_choi_coding_agent_sandbox#$KIT_CATALOG#g; s#https://fe-sandbox-serverless-sandbox-q5b80g.cloud.databricks.com#$KIT_HOST#g; s#/Users/a2040092-1d23-4dde-aa65-a4bfeb37f30b#${KIT_FOLDER#/Workspace}#g" {} +
done
grep -rnE 'austin_choi|fe-sandbox|a2040092' config/$KIT_ENV policies/claude/$KIT_ENV policies/claude/tracing/$KIT_ENV policies/codex/$KIT_ENV   # prints nothing
```

`config/$KIT_ENV/kill-switch.json` starts with an empty list; leave it. The `policies/*/$KIT_ENV/` files are what step 8 ships to
developers' machines. Last, a bundle target for this installation in each of the three bundles (the `dev` target in each file is the
kit's own workspace; leave it alone):

```bash
cat >> bundles/core/databricks.yml <<EOF
  $KIT_ENV:
    workspace:
      host: $KIT_HOST
      root_path: \${var.kit_folder}/.bundle/\${bundle.name}/\${bundle.target}
    variables:
      kit_folder: $KIT_FOLDER
      catalog: $KIT_CATALOG
      ci_application_id: $CAP_CI_APP_ID
      probe_application_id: $CAP_PROBE_APP_ID
      eval_application_id: $CAP_EVAL_APP_ID
EOF
cat >> bundles/telemetry/databricks.yml <<EOF
  $KIT_ENV:
    workspace:
      host: $KIT_HOST
      root_path: \${var.kit_folder}/.bundle/\${bundle.name}/\${bundle.target}
    variables:
      kit_folder: $KIT_FOLDER
      catalog: $KIT_CATALOG
      warehouse_id: $KIT_WAREHOUSE_ID
      alert_email: $KIT_ADMIN_EMAIL
EOF
cat >> bundles/evals/databricks.yml <<EOF
  $KIT_ENV:
    workspace:
      host: $KIT_HOST
      root_path: \${var.kit_folder}/.bundle/\${bundle.name}/\${bundle.target}
    variables:
      kit_folder: $KIT_FOLDER
      catalog: $KIT_CATALOG
      ci_application_id: $CAP_CI_APP_ID
      eval_application_id: $CAP_EVAL_APP_ID
      eval_warehouse_id:
        lookup:
          warehouse: cap-evals
      alert_email: $KIT_ADMIN_EMAIL
      integrity_reviewers: $KIT_ADMIN_EMAIL
      # The default eval suites start from task images in the kit's own registry; keep the nightly run off until yours exist (step 7).
      canary_pause_status: PAUSED
EOF
```

`cap-evals` is the SQL warehouse `bundles/core` creates in step 3; the evals bundle looks its ID up by name. Commit the branch: it is your
installation's configuration.

**CI** (your git provider's, so yours to adapt; you can skip it for a first install and run steps 3 to 5 from your machine): the workflows
under `.github/workflows/` carry the kit's own workspace values in their `env:` blocks. Replace the host, `cap-ci`'s and `cap-probe`'s
client IDs, the catalog in the probe model names (`MCP_PROBE_MODEL`, `ACCEPT_MODEL`), the Terraform state connection (`PG_CONN_STR`, after
step 3), the registry and image schema (`sandbox-images.yml`), the var file in `terraform-workspace.yml` (`env/<env>.tfvars`), and pass
`-t <env>` to the bundle commands. If your workspace has an IP access list, hosted runners can't reach it: register a runner inside your
network (`infra/terraform/workspace/README.md`).

## 3. Deploy `bundles/core` as `cap-ci`
Core creates the `cap_*` schemas, the three org model services (`coding_default`, `coding_fast`, `coding_codex`) with per-user rate limits,
the experiments, the `cap-evals` warehouse and the Lakebase project `cap-tfstate` that holds Terraform's state. Deploy it as `cap-ci`, so
`cap-ci` owns the services: a model service's owner can't be changed later (gap 46), and the service runs with its owner's rights.

**Open a new terminal** for steps 3 to 5, so your own credentials stay out of it, and go to the repository's root folder:

```bash
source ~/cap-values.sh
export DATABRICKS_CONFIG_FILE=/dev/null DATABRICKS_HOST=$KIT_HOST DATABRICKS_CLIENT_ID=$CAP_CI_APP_ID
read -rs DATABRICKS_CLIENT_SECRET && export DATABRICKS_CLIENT_SECRET     # paste cap-ci's secret, then Enter; it isn't shown
databricks current-user me -o json | jq -r .displayName                  # prints cap-ci
(cd bundles/core && databricks bundle validate --strict -t $KIT_ENV && databricks bundle deploy -t $KIT_ENV)
```

Never deploy a bundle from a person's profile: bundle state is per deployer, and a later deploy as `cap-ci` would try to create
everything again. Later, CI can do this on merge (`.github/workflows/bundles.yml`).

## 4. Apply `infra/terraform/workspace` as `cap-ci`
It grants every kit principal its access (developers' `EXECUTE` on the org services from `model_service_users`), sets the SPs'
entitlements, publishes the coding-agent config and creates the usage views and the eval results tables. Publishing replaces any
coding-agent config the workspace already has (pre-flight check 6). State goes to the `cap-tfstate` project from step 3; `cap-ci` created
it, so it can already sign in to it. In the same terminal:

```bash
EP=projects/cap-tfstate/branches/production/endpoints/primary
PG_HOST=$(databricks postgres get-endpoint $EP -o json | jq -r .status.hosts.host)
export PGPASSWORD=$(databricks postgres generate-database-credential $EP -o json | jq -r .token)   # lasts 1 hour
export PG_CONN_STR="postgres://$CAP_CI_APP_ID@$PG_HOST:5432/databricks_postgres?sslmode=verify-full"
export TF_VAR_ci_client_secret="$DATABRICKS_CLIENT_SECRET"
terraform -chdir=infra/terraform/workspace init
terraform -chdir=infra/terraform/workspace plan -var-file=env/$KIT_ENV.tfvars -out=tfplan
terraform -chdir=infra/terraform/workspace apply tfplan
terraform -chdir=infra/terraform/workspace plan -var-file=env/$KIT_ENV.tfvars -detailed-exitcode   # "No changes", exit code 0
```

If an hour has passed since the `PGPASSWORD` line, run it again before the next command. `state-owner.sql` is only needed if people
besides `cap-ci` will run Terraform (README, "State"). Once CI is set up, Terraform changes go through it (`terraform-workspace.yml`
applies only the plan a pull request approved).

## 5. Deploy `bundles/telemetry` and `bundles/evals` as `cap-ci`
Telemetry reads the usage views from step 4. The eval layer is optional: skip the second line if you don't want it, or if pre-flight
check 10 found no Sandboxes. Same terminal:

```bash
(cd bundles/telemetry && databricks bundle validate --strict -t $KIT_ENV && databricks bundle deploy -t $KIT_ENV)
(cd bundles/evals && databricks bundle validate --strict -t $KIT_ENV && databricks bundle deploy -t $KIT_ENV)
```

## 6. Check it works
- **Gateway**, in your own terminal from step 0, if `KIT_DEVELOPERS` includes you:
  ```bash
  databricks api post /ai-gateway/anthropic/v1/messages --json "{\"model\": \"$KIT_CATALOG.cap_gateway.coding_fast\", \"max_tokens\": 16, \"messages\": [{\"role\": \"user\", \"content\": \"ping\"}]}"
  ```
  It answers with a short message. The call shows in `system.ai_gateway.usage`, and on the dashboard "Coding-agent gateway (T0)"
  (the workspace's Dashboards page), about 25 minutes later.
- **Evals**, in the `cap-ci` terminal, if you deployed them. The oracle applies each task's reference solution, so this checks Sandboxes,
  verifiers and the results tables without spending model tokens (about 15 minutes, 21 tasks that need no custom images):
  ```bash
  (cd bundles/evals && databricks bundle run cap_harbor_regression -t $KIT_ENV --params suite=suites/customer.yaml,agent=oracle,attempts=1)
  ```
  The run succeeds, and every trial has reward 1 in `$KIT_CATALOG.cap_evals.harbor_trials` and on the "Coding-agent evals" dashboard.
  A run with a real agent drops `agent=oracle` (it costs tokens). The default suites (`suites/regression.yaml`, `suites/ablation.yaml`)
  need the task images from step 7.
- **Probes and policy checks** (once CI is set up): run `.github/workflows/probes.yml` and, on a pull request touching `policies/**`,
  `policy-accept.yml`.

## 7. Optional: task images for the evals
`.github/workflows/sandbox-images.yml` builds the `-sandbox` images from the task images and pushes them as `cap-image-publisher`
(manual dispatch; `push=true` publishes). Registry versions can't be deleted, so push only images you've checked. Once the default
suites' images exist, set `canary_pause_status` to `UNPAUSED` in the evals target and deploy again to start the nightly run.

## 8. Developers' machines
- **Install the managed files with your device management** (macOS profile, or file management on Linux): the `policies/claude/$KIT_ENV/`
  and `policies/codex/$KIT_ENV/` folders from step 2, with the standard tier (`policies/claude/standard/`, `policies/codex/standard/`); the
  strict and tracing tiers are opt-in. `policies/claude/README.md` and `policies/codex/README.md` say where each file goes. They are
  system-wide settings: try them on a test machine or container first, not on a laptop that already runs another coding-agent setup.
- **Pin versions:** `ug`, Claude Code and Codex at the versions in `docs/toolchain.md`.
- **Sign in:** people run `ug login`. Headless use needs a service principal and a bearer.
- `docs/admin-playbook.md` covers the rest: models, health, routine work and incidents.

## 9. Secrets and rotation
- SP OAuth secrets expire. Rotate each by minting a new one for the same SP (step 1's command) and replacing it wherever you keep it,
  then delete the old one (`databricks service-principal-secrets-proxy list/delete`).
- Nothing else the kit deploys holds a long-lived credential: Jobs mint their own runtime tokens, and developers' `ug` sessions use OAuth.
- If an SP is deleted, create it again (step 1), put the new application ID in `env/<env>.tfvars` and the bundle targets, and redeploy in
  the order above. A deleted `cap-ci` also takes the model services' owner with it: re-create the services as the new `cap-ci` (gap 46).
  The new `cap-ci` didn't create `cap-tfstate`, so it has no Lakebase role there: an admin creates one (`databricks postgres create-role
  projects/cap-tfstate/branches/production --role-id cap-ci-2 --json '{"spec": {"identity_type": "SERVICE_PRINCIPAL", "postgres_role":
  "<new application id>", "auth_method": "LAKEBASE_OAUTH_V1", "membership_roles": ["DATABRICKS_SUPERUSER"]}}'`) and gives it ownership of
  the state tables the old one owned (`infra/terraform/workspace/state-owner.sql` shows how). Not yet tested outside the kit's own workspace.

## 10. Remove the kit
**Untested: the first clean-room install will check it.** Work backwards through the install, in the `cap-ci` terminal from step 3 (for
step 2 below, also with `PGPASSWORD`, `PG_CONN_STR` and `TF_VAR_ci_client_secret` set as in step 4). A plain destroy doesn't remove
everything: Terraform protects the coding-agent config (there's no delete API, gap 1) and the four append-only eval tables, and
`bundles/core` protects the Terraform state project.

1. **Evals and telemetry:**
   ```bash
   for b in evals telemetry; do (cd bundles/$b && databricks bundle destroy -t $KIT_ENV --auto-approve); done
   ```
2. **Terraform.** Take the protected resources and `cap-ci`'s admin membership out of its state first: Terraform would otherwise refuse,
   or remove `cap-ci` from `admins` before it's done.
   ```bash
   terraform -chdir=infra/terraform/workspace state rm restful_resource.coding_agent_config databricks_group_member.ci_admin \
     databricks_sql_table.harbor_trials databricks_sql_table.harbor_gate_results databricks_sql_table.harbor_integrity databricks_sql_table.harbor_quality
   terraform -chdir=infra/terraform/workspace destroy -var-file=env/$KIT_ENV.tfvars
   ```
   The coding-agent config stays published and points at services the next step deletes. Publish your previous one in its place, if you
   had one (pre-flight check 6).
3. **Core.** The state project is protected, so unbind it, destroy the rest, then delete the project (Terraform's state goes with it):
   ```bash
   (cd bundles/core && databricks bundle deployment unbind cap_tfstate_project -t $KIT_ENV && databricks bundle destroy -t $KIT_ENV --auto-approve)
   databricks postgres delete-project projects/cap-tfstate
   ```
   If a schema isn't empty (the eval tables from step 2 are still in `cap_evals`), the destroy stops there: delete that schema with
   `databricks schemas delete $KIT_CATALOG.<schema> --force` and run the destroy again. The destroy also deletes the `harbor_runs` volume
   and every eval run in it.
4. **Admin**, in your own terminal: remove `cap-ci` from the `admins` group, take back its catalog privileges (step 1's `grants update`
   with `"remove"` in place of `"add"`) and any system-schema grant, delete the kit folder (`databricks workspace delete $KIT_FOLDER
   --recursive`), delete the SPs (`databricks service-principals delete <id>`, the `CAP_*_ID` values) and their secrets wherever you
   kept them.
