# bundles/admin: the command center

A read-only Databricks App (`cap-admin`) that puts the kit's state on one screen for the admin: evals, deployments, models and access,
the fleet, and what changed. It's the kit's one custom-code UI (M11 Phase 1 in `docs/plan.md`). It writes nothing. Phase 2 would add
config writes; that hasn't been decided.

Built with AppKit 0.84.0 (TypeScript, React): `app/server/server.ts` holds four read-only routes, `app/config/queries/*.obo.sql` the
warehouse queries, and `app/client/src/pages/` the six pages. Verdict colours: green only for `improvement`; amber for
`no_detectable_change`, since drops under the MDE can still be there; red for `regression` and `incomplete` (too few valid trials to
judge); grey for nothing to compare yet. Each verdict shows its first reason.

## Who it reads as

| What | Read as | How |
|---|---|---|
| Every table and view (`cap_evals`, `cap_obs`, `system.lakeflow`) | The signed-in admin | `*.obo.sql` queries through the app's `sql` scope, on the `cap-evals` warehouse |
| The published coding-agent config | The signed-in admin | `ai-gateway` scope (it has no read-only form; the app only reads) |
| Each bundle's deployment state in `kit_folder` | The signed-in admin | `workspace.workspace:read` scope |
| The kit's model services, their routing and limits, who can call them (effective `EXECUTE`/`ALL_PRIVILEGES`, direct or inherited); kit SP names | The app's service principal | Its read-only grants (`USE_CATALOG`, `USE_SCHEMA`, `READ_METADATA` on `cap_gateway`), from `infra/terraform/workspace` once `admin_app_name = "cap-admin"` |

The app's service principal runs no queries and has no warehouse permission (an app resource would add it to the warehouse's
permissions, which `bundles/core` manages). Its route exists because an app's user token can't reach the Unity Catalog APIs: `unity-catalog` isn't a valid app
scope (M11 spike, 2026-11-11). Anyone who can open the app sees what that route returns, so only admins get `CAN_USE`
(variable `admin_user`; workspace admins can open it anyway).

## What the viewing admin needs

`SELECT` on the kit's views and tables (membership in Terraform's `obs_readers` and `eval_readers`), `SELECT` on `system.lakeflow`
(Job runs), `CAN_USE` on the `cap-evals` warehouse, and read access to `kit_folder` (bundle state). Workspace admins have the warehouse
through `admins`; for anyone else, add an entry under its `permissions` in `bundles/core/resources/sql_warehouses.yml` (core's deploys
remove grants made elsewhere). A panel whose source the admin
can't read shows the error; the other panels still load.

## Install and deploy

Order: `bundles/core` (its warehouse) → this bundle → Terraform with `admin_app_name = "cap-admin"` (the service principal's grants) →
`bundles/telemetry` and `bundles/evals`. Before that Terraform apply, Models & access says the service principal sees no model services.

CI deploys it as `cap-ci` (`.github/workflows/bundles.yml`): validate and plan on PRs; on merge, `bundle deploy` and then
`bundle run cap_admin`, because a deploy ships new code only when the app's own settings change. The Databricks Apps platform runs
`pnpm install` and `pnpm run build` on each deployment. `.github/workflows/admin-app.yml` runs typecheck, lint, tests, formatting and
the build on PRs that touch `app/`.

The app's compute runs all the time it's started (Medium size, 0.5 DBU an hour). Stop it with `databricks apps stop cap-admin` when
nobody needs it; the next CI deploy starts it again.

## Changing it

No local dev server: the app is checked in CI and previewed on a deployed app. To check locally, from `app/`, with the corporate npm
mirror where the public registry is blocked (`COREPACK_NPM_REGISTRY` and `npm_config_registry`):

```bash
pnpm install --frozen-lockfile
pnpm run typecheck && pnpm run lint && pnpm run lint:ast-grep && pnpm test && pnpm run format && pnpm run build
```

After adding or changing a query, regenerate its result types as a user who can read the tables, and commit
`shared/appkit-types/analytics.d.ts` (the deploy doesn't regenerate them: the app's service principal can't read the tables):

```bash
DATABRICKS_CONFIG_PROFILE=<your profile> DATABRICKS_WAREHOUSE_ID=<cap-evals warehouse ID> pnpm exec appkit generate-types --wait
```

Each query's `-- @param catalog STRING = <catalog>` line gives type generation a catalog to describe; at run time the app binds its own
`catalog` variable.

AppKit's usage reporting to Databricks is off (`disableInternalTelemetry`, plus `DISABLE_APPKIT_INTERNAL_TELEMETRY` in the app's env),
as the kit turns off vendor telemetry everywhere.

## Not shown, because Databricks doesn't record it

The CI runner itself (the probes' last success stands in for it), which config revision or policy tier each machine has (gap 65), who
edited the coding-agent config or a grant (not in the audit log, gap 29), image builds, and the account budget.
