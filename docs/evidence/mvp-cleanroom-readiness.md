# Evidence: is the quickstart ready for a fresh workspace? (2026-11-04)

Before the first clean-room install, the install order in `docs/quickstart.md` was checked against how the kit's own workspace was
actually built. That workspace grew from spikes, so several objects that a fresh install has to create were made by a person before
`cap-ci` existed, and the order had never been exercised. Four things would have failed in a fresh workspace.

## What would have broken
| Step | What fails | Why the kit's own workspace never saw it | Fix |
|---|---|---|---|
| 3 (`bundles/core`) | The Lakebase role for `cap-ci`: `role with that name already exists` | A developer created `cap-tfstate`, so `cap-ci` was not its creator and needed a role. Whoever creates a project gets a role (`DATABRICKS_SUPERUSER`) automatically. | The role moved to the `dev` target's own `resources`; other targets rely on the creator's role. |
| 4 (Terraform) | Tables and grants in `cap_evals`, on the volume `cap_evals.harbor_runs` and on `cap_images`: none exist yet | `cap_evals` and `harbor_runs` came from `bundles/evals` (step 5), and no bundle created `cap_images`; all three were made by the developer early on | All three are in `bundles/core` now (step 3). |
| 4 (Terraform) | `databricks_grant.catalog_ci` revokes the `CREATE SCHEMA` the admin grants in step 1 | `cap-ci` never created a schema in the kit's workspace: every `cap_*` schema there is developer-owned | `catalog_ci` lists `CREATE_SCHEMA`. |
| 6 and 8 | Developers can't call the org services | Terraform granted `EXECUTE` only to `cap-probe` and `cap-eval`; the developer owns the services in the kit's workspace, which hides it | New variable `model_service_users`: `USE_SCHEMA` on `cap_gateway`, `EXECUTE` on each live service (the kill switch drops these too), and `USE_CATALOG` for them and the readers (`catalog_users`). |

The quickstart also used `P="--profile …"` and then `$P`, which zsh (the macOS default shell) passes as one argument (`unknown flag:
--profile …`); it now exports `DATABRICKS_CONFIG_PROFILE`.

## Checks
- **Lakebase creator role:** a scratch project `cap-scratch-rolecheck` created by the developer had one role, `austin-choi`
  (`postgres_role` = the creator, `DATABRICKS_SUPERUSER`). Creating a second role for the same identity returned `role with that name
  already exists`. The project was deleted afterwards; `cap-tfstate` was never touched. The CLI's `create-role` has a
  `--replace-existing` flag for this case; the bundle resource doesn't use it.
- **Who created the kit's objects:** `cap_evals`, `cap_gateway`, `cap_obs`, `cap_traces`, `cap_skills_beta`, `cap_images` and the
  `harbor_runs` volume are owned and were created by the developer (2026-10-30 to 11-02). The trace tables of both experiments were
  created in the same second as their experiment, so `bundles/core` creates them in step 3 and Terraform's grants on them in step 4 hold.
- **The fixes leave the kit's workspace unchanged:** `bundles/core` plans 0 changes with the role under the `dev` target. Terraform plans 5
  to add, 1 to change, 0 to destroy (`CREATE_SCHEMA` for `cap-ci`; the developer's catalog, schema and three service grants). Moving the
  three objects into `bundles/core` needs the kit workspace's bundle state moved with them (unbind from `bundles/evals`, bind into
  `bundles/core`) before the change deploys; without it, `bundles/evals` would plan to delete the schema and the volume.
- **Applying #84 in the kit's workspace** (run `41932624336`): `CREATE_SCHEMA` for `cap-ci` and the developer's catalog and schema grants
  applied; the three `EXECUTE` grants on the services failed with `Principal 'cap-ci' does not have MANAGE on MODEL_SERVICE`. There the
  developer owns the services (gap 46's development exception), and catalog `MANAGE` doesn't extend to them. So the kit workspace's
  `model_service_users` is empty (the owner needs no grant); in a fresh install `cap-ci` owns the services and can grant on them. The same
  limit would stop a kill-switch apply from revoking `cap-probe`'s and `cap-eval`'s grants there (not tried).
- **Pre-flight checks** (`docs/prerequisites.md`): every command ran read-only against the kit's workspace in zsh and bash; a model
  that doesn't exist reports `MISSING`.
- **Value swap** (quickstart step 2): run on scratch copies of `config/dev` and the three `policies/*/dev` folders in zsh and bash; no
  dev value is left, and the JSON and TOML files still parse.

## Not checked
The teardown (quickstart section 10) and the new-`cap-ci` path in section 9 are written from the APIs' behaviour, not run: running them
in the kit's own workspace would remove it.
