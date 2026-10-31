# infra/terraform/workspace

Workspace-level identities and access for the kit: service principals, per-principal Unity Catalog grants
(`databricks_grant`, which is authoritative only for its one principal), and the DeepWiki MCP service with its schema-level
UC connection. The objects it grants on (`cap_*` schemas, org model services) come from `bundles/core`, so deploy that first.

## State

Terraform state lives in the kit's Lakebase Postgres project `cap-tfstate` (declared in `bundles/core/resources/tfstate.yml`),
through Terraform's built-in `pg` backend: database `databricks_postgres`, schema `cap_workspace_dev`. Locking uses Postgres
advisory locks. The password is a Lakebase OAuth credential that lasts 1 hour; mint a fresh one per run.

```bash
EP=projects/cap-tfstate/branches/production/endpoints/primary
HOST=$(databricks postgres get-endpoint $EP --profile coding-agent-platform-sandbox -o json | jq -r .status.hosts.host)
export PGPASSWORD=$(databricks postgres generate-database-credential $EP --profile coding-agent-platform-sandbox -o json | jq -r .token)
# The role is your Databricks user name (URL-encode @ as %40), or the SP's application ID in CI.
export PG_CONN_STR="postgres://<role>@$HOST:5432/databricks_postgres?sslmode=verify-full"
export TF_VAR_databricks_profile=coding-agent-platform-sandbox
terraform init && terraform plan
```

Use `sslmode=verify-full`. With `require`, lib/pq sends no TLS SNI, and Lakebase rejects the connection (`pq: Connection does not have SNI`).
Don't put the credential on a command line (for example `env -i PGPASSWORD=...`); export it so it stays out of argv and logs.
Run with a clean environment: developer shells export `DATABRICKS_*`, which retargets the provider.

## Identities

| SP | Purpose | Access |
|---|---|---|
| `cap-ci` | Runs Terraform and bundle deploys from GitHub Actions | Lakebase role on `cap-tfstate` (`bundles/core`). Its OAuth secret is UC secret `cap_secrets.cap_ci_oauth`. |
| `cap-probe` | Calls the gateway like a developer | Consumer entitlement; `USE_CATALOG`, `USE_SCHEMA` on `cap_gateway`, `EXECUTE` on `coding_default`, `coding_fast` and `deepwiki` |
| `cap-image-publisher` | Pushes `-sandbox` images to Artifact Registry | `USE_CATALOG`; `USE_SCHEMA`, `CREATE_VOLUME`, `WRITE_VOLUME`, `READ_VOLUME` on `cap_images`. Its OAuth secret is UC secret `cap_secrets.cap_image_publisher_oauth`. Imported from the image spike. |
