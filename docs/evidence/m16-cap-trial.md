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

## Terraform (this PR)
- `variables.tf`: required `trial_client_id`. It's required, not optional, because an optional value would let an install quietly keep
  running trials as `cap-eval`.
- `main.tf`:
  - the SP lookup;
  - the consumer entitlement, as `cap-probe` has;
  - `USE_CATALOG` on the kit catalog;
  - `USE_SCHEMA` on `cap_gateway`;
  - `EXECUTE` on the live org services, so the kill switch drops it too.

  It's left out of `catalog_users`, like the other kit SPs.
- No volume, trace, result-table or kit-folder grants. The fixture view and warehouse `CAN_USE` that component tasks need come with PR-G,
  when trials run as `cap-trial`.
- `eval_results.tf`: a `labels map<string,string>` column, last in `harbor_trials` and `harbor_gate_results`, so the provider adds it in
  place. Both tables are append-only with `prevent_destroy`.

## Acceptance (after the apply)
*Pending:*
- the PR's plan shows only creates, plus in-place updates of the two tables, and no replace or destroy;
- a second plan exits 0;
- as `cap-trial`, through the eval Job's path (`cap-eval` reads the secret and builds a client for `cap-trial`):
  - create a Sandbox, then print its identity and mounts;
  - make one gateway call from inside it;
  - check that `cap_traces.agent_turns`, the `evals_code` and `harbor_runs` volumes, and `MODIFY` on `harbor_trials` are denied through the
    APIs;
- then the secret's owner revokes `cap-eval`'s `READ_SECRET` and `USE_SCHEMA` until PR-G (residual risks, last bullet).

That settles whether the consumer entitlement is enough to create a Sandbox (S3-D2). If not, `workspace_access` comes in a second PR. It
also settles which OAuth scopes the secret can be cut to without breaking the in-Sandbox helper (S4-D1).

## Residual risks
These remain once trials run as `cap-trial`:
- **Metadata:** `account users` has `BROWSE` on the kit catalog in this workspace, so `cap-trial` sees every kit object's name and
  metadata, but no data.
- **Shared writes:** `/Workspace/Shared` gives `users` `CAN_MANAGE`, and a workspace SP is in `users`, so a trial can write there and in
  any other place every user can write. That includes another catalog's volumes, if they're open to `account users`. The kit runs nothing
  from `/Workspace/Shared`: scratch submits use the evals bundle root, and nothing a trial writes there is read back by the kit.
- **More Sandboxes:** `cap-trial` can create Sandboxes of its own, limited only by the workspace's quotas.
- **The secret itself:** it lets whoever holds it create Sandboxes and call the models as `cap-trial`. PR-G's rule is that it never enters
  a Sandbox: the Job reads it, builds the client outside the trial, and `harbor_job.py` scrubs it from every output file.
- **Until PR-G:** trials still carry `cap-eval`'s credential, so an agent under test can read `cap_trial_oauth`'s value. Its rights are a
  subset of `cap-eval`'s, but it's a secret that lasts until 2026-12-15, where the Sandbox's own token lasts an hour, refreshed for 24 hours.
  A read that names the secret is `kit_data_access`, a hack, but the scan is pattern-based and sends no alert. So Austin's decision
  (2026-11-19) is to revoke `READ_SECRET` right after this PR's acceptance check, the only reader before PR-G, and grant it again in PR-G.
