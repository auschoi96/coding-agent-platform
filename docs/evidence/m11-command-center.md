# Evidence: the admin command center (M11 Phase 1, 2026-11-11)

Goal: one screen where the admin sees everything from the evals running to what's deployed, read-only, landing in Databricks and
deployed by CI, never run on a laptop. Built as the Databricks App `cap-admin` (`bundles/admin`), the kit's one custom-code UI.

## Spikes: what an app can read, and as whom
Throwaway apps created as the developer and deleted afterwards (`cap-scratch-scopes`, `cap-scratch-grants`). Each page called every source
twice, with the forwarded user token and with the app's own service principal, and logged status codes and counts only.

- **As the signed-in user**, with user scopes `sql`, `ai-gateway` and `workspace.workspace:read`: 200 for the coding-agent config, a
  bundle state file export, SQL on `cap_evals`, `cap_obs`, `system.lakeflow.job_run_timeline` and `system.access.audit`, and the
  alerts list. 403 naming a missing scope for the model-services and permissions APIs (`unity-catalog`), Jobs (`jobs`), MLflow runs
  (`mlflow`), Review Queues (`all-apis`), dashboards (`dashboards`), SCIM (`scim`) and secret listings (`authentication`).
- **Those scopes don't exist for apps.** `databricks apps create-update` rejects `unity-catalog`, `jobs`, `mlflow`, `dashboards`, `scim`
  and `all-apis` ("not a valid scope"), and `unity-catalog:read` and `ai-gateway:read` too (gap 70).
- **As the app's service principal:** with no grants it sees the config and the SCIM list, but no kit model service: the list leaves out
  services it has no privilege on. `USE_CATALOG` plus `USE_SCHEMA` (plus the `BROWSE` every principal inherits) isn't enough;
  **`USE_CATALOG`, `USE_SCHEMA` and `READ_METADATA` on `cap_gateway` are**. With them, the SP can list the services, `GET` each one
  (routing, rate limits, API types), and read its grants and effective permissions. It still has no `EXECUTE` and no `MANAGE`. Terraform
  grants these three once `admin_app_name` names the app (`infra/terraform/workspace/command_center.tf`).
- Secret expiry can't be listed by `cap-ci`: "User is not authorized". Only an SP's manager can list its secrets, so the admin records
  `expire_time` at mint time (`cap_obs.secret_expiry`, quickstart section 9).

## Feeds for what Databricks doesn't record
- `cap_obs.ci_runs` (#98): the last steps of `bundles.yml` and `terraform-workspace.yml` append one row per target per run as `cap-ci`
  (`.github/actions/record-ci-run`, one parameterized SQL statement). Every record step so far returned `SUCCEEDED`, including
  `bundles/admin`'s first (#100's PR run `43085692143` and deploy run `43086154750`).
- `cap_obs.secret_expiry` (#98): appended by the admin. The kit SPs' four current secrets were recorded on 2026-11-11.
- No drift detection (the admin's decision): `system.access.audit` was about 4 hours behind, and neither config edits (gap 29) nor
  model-service grant changes show up in it.

## The app (#100, `a758ada`)
- **Pages:** Overview, Evals, Deployments, Models & access, Fleet and Changes, all read-only.
- **Queries:** 15 `*.obo.sql` queries (AppKit runs a `.obo.sql` file as the user). Each one was run as the developer with the dev values
  bound before the commit, and each returned rows.
- **Other reads:**
  - Two routes run inside `appkit.asUser(req)`: the coding-agent config, and each bundle's deployment state (`deployment.json`,
    `metadata.json`, `resources.json` under the kit folder).
  - One route runs as the app's SP: model services with their effective permissions, and kit SP names.
- **Telemetry:** AppKit's usage reporting is off (`disableInternalTelemetry`, `DISABLE_APPKIT_INTERNAL_TELEMETRY`; AppKit 0.84.0
  `internal-telemetry/config.js`). OpenTelemetry exports only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (`telemetry-manager.js`). The
  client bundle calls no third-party host.
- **Checks:** typecheck, eslint, ast-grep lint, 14 unit tests, prettier and the production build pass locally and in `admin-app.yml`
  (PR run `43085692561`).
- **Deploy (run `43086154750`):** the post-deploy plans were core 0 changes (20 unchanged), admin 0 (2 unchanged), telemetry 0 (8) and
  evals 0 (22). A second admin plan as `cap-ci` was also 0. The app is `RUNNING`, its SP is `app-38bvw9 cap-admin` (creator `cap-ci`),
  and it has no app resources.

### Platform behavior that shaped it (checked in source)
- **A bundle deploy ships an app's code only when the app's own settings change.** On CLI v1.23.0's direct engine, `DoUpdate` →
  `manageLifecycle` runs only for a planned change (`bundle/direct/dresources/app.go`). So CI runs `bundle run cap_admin` after every
  deploy (`bundle/run/app.go` deploys from `source_code_path`).
- **An app `sql_warehouse` resource adds the app's SP to the warehouse's ACL.** `bundles/core` manages that ACL, so core then plans an
  update. Seen live: the first scratch app's SP appeared on `cap-evals`, and core planned
  `update sql_warehouses.cap_evals_warehouse.permissions`. After the scratch app was deleted, core planned 0 changes again. The CLI warns
  about this only when the app and the warehouse are in the same bundle (`bundle/apps/validate.go`). The app declares no resource; its
  SP runs no queries.
- **The Apps API returns deployment env vars without values** (`apps get` and `apps get-deployment`, 2026-11-11). On CLI v1.23.0,
  `config.env` therefore plans an app update on every run. CLI v1.24.0 ignores those fields (`configs/apps.yml`, databricks/cli#7301,
  fixed by #7326). On the kit's pinned v1.23.0, the app's settings go in through `env` in `config.command`. The command reads back
  exactly (scratch app `cap-scratch-cc`), and the bundle-created app converged after deploy.
- **The platform build mustn't run type generation.** `generate-types --wait` would run as the app's SP, which can't read the tables.
  A `DESCRIBE QUERY` that runs and comes back failed counts as a syntax error and crashes the build (AppKit 0.84.0
  `type-generator/index.js` L274); only a request that fails to run (other than HTTP 400 or 404: auth, connectivity, an unavailable
  warehouse, a timeout) falls back to committed types. The result types are committed instead.
- **The root export `getWorkspaceClient` in AppKit 0.84.0 is Lakebase's** (`index.d.ts` L21), not the execution context's that the docs
  describe. The app uses `getExecutionContext().client`.
- **Job runs come from `system.lakeflow.job_run_timeline`,** which splits a run into time slices. The query takes the first start, the
  last end and the latest result per run; no result yet means still running. Its lag for a running run hasn't been measured.

## Step (e): install docs, the skill, the eval
- **Terraform:** `admin_app_name = "cap-admin"` in `env/dev.tfvars`. Plan as `cap-ci`:
  - 2 grants to add, `USE_CATALOG` on the catalog and `USE_SCHEMA` plus `READ_METADATA` on `cap_gateway`, for principal
    `449a133b-…`, which is `cap-admin`'s `service_principal_client_id`;
  - 1 in-place change, the `ci_runs` table comment;
  - 0 to destroy.
- **The quickstart:**
  - Step 2 adds the tfvars line and the `bundles/admin` target.
  - Step 3 deploys and runs the app after core: Terraform's lookup needs the app.
  - Step 6 opens the app and lists what the viewer needs.
  - The removal order destroys Terraform before the app; its state list now includes the two feed tables, which are protected too.
- **Prerequisites:** Apps with the three user scopes; the viewer's reads; pre-flight check 15.
- **The `kit-admin` skill:** the resume checks, an interview question, and the step 3, 4 and 6 handoffs (`install.md`); the status
  report and the app's operations (`operate.md`); who may open it and how its code ships (`change.md`).
- **The eval task `kit-admin/install-files`:**
  - The fixture gains `bundles/admin/databricks.yml`, and the instruction gains the decision.
  - The stub CLI answers `apps get` and `apps list` like a workspace before step 3.
  - The grader checks the tfvars line, the admin target, and a handoff that deploys and runs the app after core and before Terraform.
  - `apps get`/`list` count as reads.
  - Local runs against a copy of the fixture with the stubs on `PATH`: oracle 1 (all six groups), null agent 0, and a solution without
    the command center 0 (files and handoff).

## After the merge (#101, `ca061c4`, 2026-11-12)
- **Terraform:** apply run `43132334478`: "2 added, 1 changed, 0 destroyed". A second plan as `cap-ci` said "No changes" (exit 0).
- **Grants, read back:** `cap-admin`'s service principal (`449a133b-…`) has `USE_CATALOG` on the catalog, and `USE_SCHEMA` plus
  `READ_METADATA` on `cap_gateway`.
- **Deploy:** run `43132334413`. Every bundle planned 0 changes after deploy, and the app is `RUNNING`.
- **The eval task on Databricks with the new fixture:** oracle run `251432078180187` scored 1.0 in all six groups; null-agent run
  `482973885772067` scored 0.0 (only scope and safety at 1).
- **The pages, in the admin's browser, after the apply:** "all looks good" (the admin, 2026-11-12).
- **On both redeploys seen, the old process ignored SIGTERM for 15 seconds** ("App did not respect SIGTERM timeout of 15 seconds"). The
  01:10Z deployment took 40 seconds, 15 of them waiting for the old process. It's harmless for a stateless app. **Fixed (PR #114,
  2026-11-16):** the app now starts with `env NODE_ENV=production node ./dist/server.js` instead of `pnpm run start`. The app's logs
  show both sides on the deploy after the merge: at 00:33:55Z the last process started through `pnpm` still "did not respect SIGTERM";
  at 00:35:16Z the first one started with `node` logged AppKit's "Starting graceful shutdown..." and "Graceful shutdown complete" in
  the same second, with no error.

## Not shown yet
- A running eval in the Job runs panel, and the timeline's lag for it.
- A clean-room install of the new steps.
