# Evidence: M1 step 7, bundle CI as cap-ci (2026-10-31)

## Decisions (Austin, 2026-10-31)
- SP `cap-ci` is the only deployer of the `dev` target, like Terraform. On a PR, CI runs `validate --strict` and `plan` (plans in the job summary); on merge it deploys, then requires a 0-change plan.
- Migrate the existing objects by binding them into `cap-ci`'s state, and stop on any recreate or delete. The one recreate, the T0 dashboard, was accepted.

## Workflow (`.github/workflows/bundles.yml`)
- **Triggers:** PRs and pushes to `main` touching `bundles/**`, `evals/harbor/**` or the workflow, plus `workflow_dispatch`. Concurrency group `bundles-dev`. Runs on the self-hosted runner, as `cap-ci` (repo secret `DATABRICKS_CLIENT_SECRET`), with CLI 1.23.0 from `databricks/setup-cli`.
- **Steps, in bundle order core → telemetry → evals:**
  - `databricks current-user me`;
  - `bundle validate --strict`;
  - `bundle plan`, written to the job summary, with a warning annotation when a plan deletes or recreates;
  - on `main` only: `bundle deploy --auto-approve`, then a plan that must read `Plan: 0 to add, 0 to change, 0 to delete`.
- **Targets:** `dev` now sets `workspace.host` instead of `workspace.profile`, so CI authenticates from the environment. Locally, `--profile` is passed explicitly.

## Migration
- **State belonged to the developer.** It lived under `/Workspace/Users/austin.choi@…/.bundle/cap-{core,telemetry,evals}/dev`; `cap-ci`'s root (`/Workspace/Users/a2040092-…/.bundle/…`) had no `state/` folder.
- **The local cache hides that.** A bundle command picks its state from the local `.databricks/bundle/dev/resources.json` cache when the remote state is missing or older. So the first local commands as `cap-ci` showed the developer's state: `bind` answered "Resource already managed", and plans showed only path changes. CI's clean checkout would have seen no state and planned to create everything. The local helper (`~/.cap-dev/scripts/bundle-ci.sh`) now deletes `.databricks/bundle/dev` before every command; after that, a `cap-ci` plan showed `create` for every object, as CI would.
- **Binding from a clean cache writes `cap-ci`'s remote state.** After one `bind`, `state/resources.json` appeared under `cap-ci`'s root, and the next plan (cache cleared again) showed that object as `update`. All 16 objects were bound:
  - core: 2 experiments, 2 model services, Lakebase project `cap-tfstate` and role `cap-ci`, 5 schemas, warehouse `cap-evals`;
  - telemetry: the alert and the dashboard;
  - evals: the Job, schema `cap_evals` and volume `harbor_runs`.
- **The migration plan as `cap-ci`:**

| Bundle | Planned change |
|---|---|
| core | Both experiments move into `cap-ci`'s home (`name` update in place; IDs and trace locations unchanged). Experiment and warehouse permissions are re-recorded. No change to the model services, schemas, Lakebase project or role. |
| telemetry | The alert moves in place (`parent_path` update). **The dashboard is recreated**: `parent_path` is "spec:immutable" for dashboards, so a new ID and the old one goes to trash. |
| evals | The Job's `python_file` and `--code-dir` point at `cap-ci`'s bundle files (in place); Job permissions are re-recorded. |

  There are no deletes besides the dashboard recreate.
