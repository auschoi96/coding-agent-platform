# M16 PR-F: `cap-trial`, the identity eval trials will run as (2026-11-19)

M16 §4 Phase 2 (`docs/plan.md`). Every Databricks Sandbox runs with its creator's credential and mounts (gap 76,
`docs/evidence/m16-spikes.md`). PR-G makes the eval Job create trial Sandboxes as `cap-trial`. This PR creates the identity, gives it only
what a trial needs, and adds the `labels` column the later PRs write. Until PR-G, trials still run as `cap-eval`.

## The service principal and its secret (Austin, 2026-11-19)
Austin ran a local, reviewed script (`~/.cap-dev/tmp/create-cap-trial.py`, not kit code) as the developer profile:
- **SP:** workspace service principal `cap-trial`, id `77435796750329`, application id `579e6b2f-0e06-4181-8433-6b0409faeeee`. It was
  created bare, with no entitlements or grants; Terraform gives it those (below).
- **Secret:** one OAuth secret, unscoped, expiring 2026-12-15T11:59:59Z like the other kit secrets. It was minted straight into the UC
  secret `cap_secrets.cap_trial_oauth`, owned by Austin, and never printed. Before storing it, the script checked an M2M token exchange as
  `cap-trial` (`ok`). It would have deleted the minted secret if anything had failed.
- **Expiry:** recorded in `cap_obs.secret_expiry` for the command center. Rotation is in the local rotation script's list, UC only: no
  GitHub secret.

## `cap-eval` reads the secret
The secret's owner granted, once and outside Terraform (`~/.cap-dev/tmp/grant-cap-eval-trial-secret.sh`, run by Austin):
- `USE_SCHEMA` on `cap_secrets`;
- `READ_SECRET` on `cap_trial_oauth`.

`cap-ci` can't grant on a secret it doesn't own, and giving it ownership or `MANAGE` on `cap_secrets` would let Terraform manage every kit
secret. `databricks grants get` showed exactly those two privileges for `cap-eval`.

**Read check (run 66848347130545, print-only, as `cap-eval`).** A one-time `jobs submit` with `run_as` `cap-eval` ran a script from a
scratch folder beside the evals bundle's `files/`, where only `cap-ci` and admins can write. The folder was deleted afterwards. The script
printed only the identity and, per call, ok plus whether `effective_value` was empty, or the exception class:
```
identity: 6928a414-d702-4592-8a7a-d52d0b5cbae7
include_value=False: ok; effective_value empty
include_value=True: ok; effective_value non-empty
```
So `USE_SCHEMA` plus `READ_SECRET` is enough to read the value, and PR-G's design stands.

**Docs and source disagree.** The SDK's `get_secret` docstring (databricks-sdk 0.168.0 `service/catalog.py`, `SecretsUcAPI.get_secret`)
says the caller must be a metastore admin, the secret's owner or hold `MANAGE`, with `READ_SECRET` on top for the value. The server
returned the metadata and the value without `MANAGE`. The value is in `effective_value`; `value` is input-only.

**Negative control (run 801905880596736, the same pattern).** It checked `cap_probe_oauth`, a secret `cap-eval` holds nothing on, and the
schema's listing. The script printed only the lines below, the number of secrets the listing returned, and never a name:
```
identity: 6928a414-d702-4592-8a7a-d52d0b5cbae7
other secret, include_value=False: ok; effective_value empty
other secret, include_value=True: PermissionDenied PERMISSION_DENIED
list secrets in the schema: ok; 3 returned
```
So `READ_SECRET` is per secret: `USE_SCHEMA` reads no other secret's value. It does expose every secret's metadata in the schema (name,
comment, owner, expiry), which the docstrings again say needs `MANAGE`. Kit secret metadata holds no credentials.

## Terraform (#144, then the entitlement in a follow-up)
- `variables.tf`: required `trial_client_id`. It's required, not optional, because an optional value would let an install quietly keep
  running trials as `cap-eval`.
- `main.tf`:
  - the SP lookup;
  - workspace access. #144 gave it the consumer entitlement, as `cap-probe` has, and the acceptance run showed the Sandbox API refuses
    a consumer (below), so the follow-up replaced it;
  - `USE_CATALOG` on the kit catalog;
  - `USE_SCHEMA` on `cap_gateway`;
  - `EXECUTE` on the live org services, so the kill switch drops it too.

  It's left out of `catalog_users`, like the other kit SPs.
- No volume, trace, result-table or kit-folder grants. The fixture view and warehouse `CAN_USE` that component tasks need come with PR-G,
  when trials run as `cap-trial`.
- `eval_results.tf`: a `labels map<string,string>` column, last in `harbor_trials` and `harbor_gate_results`, so the provider adds it in
  place. Both tables are append-only with `prevent_destroy`.

## Acceptance
**#144 (2026-11-19):**
- The PR's plan was 7 to add (the entitlements, two grants and the four model-service grants) and 2 updated in place (the `labels`
  column, nothing else), with nothing replaced or destroyed. The apply matched, and a second plan as `cap-ci` exited 0.
- `grants get-effective` for `cap-trial`, read-only as the developer, and as `cap-ci` for the model service:
  | Object | `cap-trial`'s effective privileges |
  |---|---|
  | `cap_traces.agent_turns`, `cap_evals.harbor_trials`, `cap_evals.harbor_gate_results` | none |
  | volumes `cap_evals.evals_code`, `cap_evals.harbor_runs` | none |
  | schemas `cap_images`, `cap_secrets`; secret `cap_trial_oauth` | none |
  | the kit catalog | `BROWSE`, `USE_CATALOG` (`account users`) |
  | `cap_gateway.coding_fast` | `EXECUTE` |
- **The Sandbox check failed** (run 88955679692863, print-only, as `cap-eval`). The script read the secret and built the `cap-trial`
  client (`/Me` returned `cap-trial`'s application ID), then tried to create a Sandbox as `cap-trial` from the default image and from
  `fix-git`'s `-sandbox` image. Both creates returned 403, and listing Sandboxes failed with: "This API is disabled for users without
  the workspace-access entitlement." **So S3-D2 is settled: a consumer can't create a Sandbox.** Nothing was created. The scratch folder
  was deleted.
- The secret's owner revoked `cap-eval`'s `READ_SECRET` and `USE_SCHEMA` during that run, after the read: both now `[]`.

**#145, workspace access (2026-11-19):**
- Its plan updated `databricks_entitlements.trial` in place (`workspace_access` false to true, `workspace_consume` true to false), and
  nothing else. The apply matched, and a second plan as `cap-ci` exited 0.
- The secret's owner granted `cap-eval` the secret again, and the same script ran (run 700976963484836). The owner revoked once the run
  had finished, and both lists are `[]` again.
- **The default image passed**:
  | Check, as the Sandbox's own credential | Result |
  |---|---|
  | `/Me` (spike S3's P4) | `cap-trial`'s application ID, from a 1-hour token |
  | Mounts | `/Volumes` and `/Workspace`; `/Workspace/Users` shows no entries |
  | The kit bundle root, through the mount | not readable |
  | `evals_code` and `harbor_runs`, through the mount | not readable; `harbor_runs` not writable |
  | A gateway call (`coding_fast`, 5 tokens) | 200 |
  | Files API on `evals_code` and on `harbor_runs` | 403 and 403 |
  | `cap_trial_oauth`: metadata, then the value | 200 (`BROWSE`), then 403 |
  | The token list API | 403 |
  | Jobs visible, SQL warehouses visible | 0, 0 |
- **The `fix-git` `-sandbox` image failed:** creating it as `cap-trial` was refused (`PermissionDenied`). A Sandbox's creator pulls its
  image, so `cap-trial` needs `READ_VOLUME` on `cap_images`, which #146 adds.
- **Two results to confirm with PR-G's run**, which prints counts as well as status codes:
  - The Workspace API list of the kit bundle root returned 200, but the mount said "not readable", and no ACL on `.bundle` or any
    bundle's folder grants `users` or `cap-trial` anything. That 200 is probably an empty listing.
  - The 0 warehouses: `cap-trial` is in `users` (the workspace's `users` group lists it; an SP's own `groups` field leaves that group
    out), and the starter warehouse gives `users` `CAN_USE`. But `cap-trial` had no SQL access then, which SQL warehouses need.
- No Sandboxes were left, and the scratch folder was deleted. **S3-D2 is settled:** workspace access creates and runs a Sandbox, and a
  custom image also needs `cap_images` read.

**#146, what trials need before PR-G (Austin's decisions, 2026-11-19):**
- `READ_VOLUME` and `USE_SCHEMA` on `cap_images`, for the task images.
- SQL access, `USE_SCHEMA` on `cap_evals`, `SELECT` on `eval_fixture_discounts`, and `CAN_USE` on the `cap-evals` warehouse (a
  `bundles/core` variable). Today trial MCP calls carry `cap-eval`'s token; after PR-G they run as `cap-trial`, and the SQL MCP server's
  component tasks need these. The server's `execute_sql` tool takes only `query` as arguments. A warehouse can be named only through the
  call's `_meta.warehouse_id`, which the harnesses don't send (a fair reading, untested), so the server picks one among the warehouses the
  caller can use, by a rule that isn't published. That can be the starter warehouse, which is open to `users`. Austin: "SQL + cap-evals, accept risk"
  (residual risks, below).
- Personal access tokens: "Record as residual for now", revisited before PR-G's first trial run (below).
- The adopter's secrets schema: the admin creates and owns it, and grants `cap-eval` by hand (PR-G documents it).

**The kit's workspace objects, read from outside (2026-11-19, done):** workspace access is what would let a trial reach them, so their ACLs
were read as the developer, a workspace admin, for `users`, `account users` and `cap-trial`. None of them grants any of those anything:
- the six `cap-*` Jobs;
- the `cap-evals` and `cap-coding-agents` experiments;
- the `cap-evals` warehouse;
- the kit folder, its `.bundle` and the evals bundle's `dev` root.

The OAuth scopes of the secret are PR-G's: the in-Sandbox token is the platform's, not one minted from the secret.

## Residual risks
These remain once trials run as `cap-trial`:
- **Metadata:** `account users` has `BROWSE` on the kit catalog in this workspace, so `cap-trial` sees every kit object's name and
  metadata, but no data.
- **Shared writes:** `/Workspace/Shared` gives `users` `CAN_MANAGE`, and a workspace SP is in `users`, so a trial can write there and in
  any other place every user can write. That includes another catalog's volumes, if they're open to `account users`. The kit runs nothing
  from `/Workspace/Shared`: scratch submits use the evals bundle root, and nothing a trial writes there is read back by the kit.
- **More Sandboxes:** `cap-trial` can create Sandboxes of its own, limited only by the workspace's quotas.
- **Workspace access:** a Sandbox's token can call the Workspace, Jobs and SQL APIs as `cap-trial`, and reach whatever `cap-trial` or
  `users` is granted there. The acceptance reads the kit's own objects' ACLs. Anything else open to `users` in the workspace is open to a
  trial too. Checked read-only in this workspace (2026-11-19):
  - **Personal access tokens:** enabled, at most 90 days, and no token permissions are set, so every user with workspace access can
    create one. A trial's 1-hour Sandbox token could mint a 90-day `cap-trial` token that outlives the trial. This is already true today
    for `cap-eval`, which has workspace access and whose credential every trial carries until PR-G. The fix is a workspace setting,
    the admin's call: token permissions that name who may create tokens, never `users`. Not tested by creating one.
  - **SQL:** with SQL access (#146), a trial can use any warehouse `users` can use, because the SQL MCP server picks among them and the
    harnesses' calls don't name one. In this workspace that's the starter warehouse, so a trial can run SQL on any table `account users` can read,
    and wake that warehouse. Austin accepted this (2026-11-19); the alternative was taking `users`' `CAN_USE` off the starter warehouse.
  - **Jobs:** a trial can't see or run the kit's eval Jobs (their ACLs have no `users` entry), but could likely submit serverless runs
    of its own (cost). Not tested, since a submit is a write.
- **The secret itself:** it lets whoever holds it create Sandboxes and call the models as `cap-trial`. PR-G's rule is that it never enters
  a Sandbox: the Job reads it, builds the client outside the trial, and `harbor_job.py` scrubs it from every output file.
- **Until PR-G:** trials still carry `cap-eval`'s credential, so an agent under test can read `cap_trial_oauth`'s value. Its rights are a
  subset of `cap-eval`'s, but it's a secret that lasts until 2026-12-15, where the Sandbox's own token lasts an hour, refreshed for 24 hours.
  A read that names the secret is `kit_data_access`, a hack, but the scan is pattern-based and sends no alert. So Austin's decision
  (2026-11-19) is to revoke `READ_SECRET` right after this PR's acceptance check, the only reader before PR-G, and grant it again in PR-G.
