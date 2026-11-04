# Quickstart: install the kit in your workspace

**Draft (2026-11-04): this order follows the kit's dependencies, but no one has run it end to end in a fresh workspace yet.** The first
clean-room install will correct it; until then, report anything that doesn't match.

This takes a workspace admin, a metastore admin for one grant, and whoever owns your CI. You end with: the org model services behind
Unity Gateway, the coding-agent config published, the policy tiers ready for your device management, usage dashboards and alerts, and
(optionally) the nightly eval canary. Developers then install `ug` and the managed files on their machines (step 8).

Read `docs/prerequisites.md` first: it lists what your account, workspace and network need, and which items are optional.

## 0. Choose your values
Write these down; every later step uses them.

| Value | Example | Used by |
|---|---|---|
| Environment name `<env>` | `prod` | `config/<env>/`, `infra/terraform/workspace/env/<env>.tfvars`, your bundle target |
| Workspace URL and ID, account ID | `https://<workspace>.cloud.databricks.com`, `1234567890123456` | Terraform, bundles, CI, clients |
| Kit catalog (existing, with managed storage) | `coding_agents` | every layer: the kit creates its `cap_*` schemas in it |
| A SQL warehouse for the T0 views and dashboard | any serverless warehouse ID | Terraform `warehouse_id`, `bundles/telemetry` |
| Kit folder | `/Workspace/Shared/cap-kit` | all bundles (`kit_folder`): bundle state, files and experiments. Pin it; changing it later moves or re-creates kit objects |
| Alert email, eval reviewers | `ai-platform@example.com` | `bundles/telemetry`, `bundles/evals` |

## 1. Create the kit's service principals (workspace admin)
The kit doesn't create its own identities: `cap-ci` deploys everything, so it has to exist first, and the first deploy refers to the
others (`infra/terraform/workspace/README.md`, "Bootstrap").

```bash
P="--profile <your admin profile>"
for name in cap-ci cap-probe cap-eval; do databricks service-principals create --display-name $name $P; done
# Only if your eval tasks use custom images (evals/harbor/sandbox-image):
databricks service-principals create --display-name cap-image-publisher $P
databricks service-principals list --filter 'displayName sw "cap-"' -o json $P   # note each applicationId and id
```

Then, still as an admin:
- **Add `cap-ci` to the workspace `admins` group.** It manages the other SPs' entitlements and rule sets and publishes the coding-agent
  config. Terraform keeps that membership afterwards (`databricks_group_member.ci_admin`).
- **Make `cap-ci` the owner of the kit catalog** (Catalog Explorer > catalog > Owner, or `ALTER CATALOG <catalog> OWNER TO \`<application id>\``).
  It creates the `cap_*` schemas, so it needs `CREATE SCHEMA` there, and Terraform grants on the catalog as `cap-ci`. Ownership is the simplest
  way to give it both.
- **Metastore admin:** grant `cap-ci` `SELECT` on `system.ai_gateway` and `system.billing`. The T0 views read them with their owner's rights.
- **Mint OAuth secrets** for `cap-ci` (deploys) and `cap-probe` (scheduled probes), straight into your CI's secret store, without printing
  them. With GitHub, for example:
  ```bash
  databricks service-principal-secrets-proxy create <cap-ci id> -o json $P | jq -r .secret | gh secret set DATABRICKS_CLIENT_SECRET
  databricks service-principal-secrets-proxy create <cap-probe id> -o json $P | jq -r .secret | gh secret set CAP_PROBE_CLIENT_SECRET
  ```
  Secrets expire (the kit's own last 30 days). Section 9 covers rotation.

## 2. Put your values in the repo
- **Terraform:** copy `infra/terraform/workspace/env/dev.tfvars` to `env/<env>.tfvars` and replace every value (catalog, `environment`,
  workspace and account IDs, warehouse, host, the SP application IDs, deployers and readers). Leave `image_publisher_client_id` out if you
  skipped that SP.
- **Config:** copy `config/dev/` to `config/<env>/`. In `coding-agent-config.json`, replace the catalog in every model service name; keep
  `kill-switch.json` with an empty list.
- **Bundles:** in `bundles/core`, `bundles/telemetry` and `bundles/evals`, `databricks.yml` has a `dev` target with the kit's own values. Copy
  it to a target named `<env>` with your values (`workspace.host`, `kit_folder`, `catalog`, the SP application IDs, `warehouse_id`,
  `alert_email`, `integrity_reviewers`), and make it the default (`default: true`, removed from `dev`) or pass `-t <env>` everywhere.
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
export DATABRICKS_CONFIG_FILE=/dev/null DATABRICKS_HOST=<workspace URL> DATABRICKS_CLIENT_ID=<cap-ci application id>
read -rs DATABRICKS_CLIENT_SECRET && export DATABRICKS_CLIENT_SECRET     # paste; it isn't echoed
cd bundles/core && databricks bundle validate --strict -t <env> && databricks bundle deploy -t <env>
```

Never deploy a bundle from a person's profile: bundle state is per deployer, and a later CI deploy would try to re-create everything.

## 4. Apply `infra/terraform/workspace` as `cap-ci`
It grants every kit principal its access, sets the SPs' entitlements, publishes the coding-agent config and creates the T0 views and the
eval results tables. State goes to the `cap-tfstate` project from step 3.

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
- **Gateway:** as a developer, `databricks api post /ai-gateway/anthropic/v1/messages --json '{"model": "<catalog>.cap_gateway.coding_fast",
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
  then delete the old one (`databricks service-principal-secrets-proxy list/delete`). The kit keeps copies in UC secrets
  (`<catalog>.cap_secrets.cap_ci_oauth`, `cap_probe_oauth`); keep them in step if you use them.
- Nothing else the kit deploys holds a long-lived credential: Jobs mint their own runtime tokens, and developers' `ug` sessions use OAuth.
- If an SP is deleted, create it again (step 1), put the new application ID in `env/<env>.tfvars` and the bundle targets, and redeploy in
  the order above. A deleted `cap-ci` also takes the model services' owner with it: re-create the services as the new `cap-ci` (gap 46).
