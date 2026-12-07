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
- **State belonged to the developer.** It lived under `/Workspace/Users/admin@example.com/.bundle/cap-{core,telemetry,evals}/dev`; `cap-ci`'s root (`/Workspace/Users/a2040092-…/.bundle/…`) had no `state/` folder.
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

## Runs
| Run | Event | Result |
|---|---|---|
| `41253937033` | PR #14 | validate and plan as `cap-ci`: exactly the local migration plan, with the delete/recreate warning on telemetry |
| `41253995215` | push (merge `d7374b4`) | **Deploy failed** on the alert after core (`2 created, 2 changed`) and the dashboard recreate (`01f1d58584a517fea54527b496cae717`, published, `embed_credentials: false`; the old one TRASHED). The alert error: `cannot update resources.alerts.probe_absence: updating id=2773025456565831: Updating parent path is not supported, please specify 'parent_path' the same as its original value: …/admin@example.com/.bundle/cap-telemetry/dev/resources (400 INVALID_PARAMETER_VALUE)`. The plan had called it an in-place update (gap 35). `bundles/evals` didn't run. |
| `41254172900` | `workflow_dispatch` on `main`, after `bundle-ci.sh telemetry deployment unbind probe_absence` | **Success.** core `14 unchanged`; telemetry `Created alerts.probe_absence` (`3447542756853131`); evals `Updated jobs.cap_harbor_regression`. The convergence step: `Plan: 0 to add, 0 to change, 0 to delete` for all three. |

## After the migration
- **The alert** `3447542756853131` keeps the 120-min window, the `0 15/30 * * * ?` UTC schedule, `notify_on_ok` and the email to the developer. It's owned by `cap-ci` (it runs as its owner, and `cap-ci` owns the T0 views), in `cap-ci`'s bundle folder. The old alert `2773025456565831` was trashed (lifecycle `DELETED`) once the new one existed; its evaluation history stays under the old ID.
- **The eval Job** runs `cap-ci`'s bundle files with `run_as` `cap-eval`. The bundle folder ACL gives `cap-ci` `CAN_MANAGE` and `cap-eval` `CAN_READ`. The post-migration oracle run `859085912880573` passed 4/4 in 196 s, and the `rewards` task succeeded.
- **The new alert's first evaluation** (2026-11-01 00:15:31) was OK, running as its owner `cap-ci`.
- **The developer's pre-migration bundle folders** (`/Workspace/Users/admin@example.com/.bundle/cap-{core,telemetry,evals}`) were deleted with Austin's OK. They held only stale state, file copies and an empty `resources` folder. Afterwards all three bundles still plan 0 changes as `cap-ci`.
