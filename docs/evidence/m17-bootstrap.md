# M17 PR-4a: the bootstrap notebook (2026-11-22)

The bootstrap is the notebook a workspace admin runs, on serverless, to install the kit from a release (PR-0,
`docs/evidence/m17-release.md`). It prepares everything cap-deploy (`docs/evidence/m17-cap-deploy.md`) needs, and deploys nothing
itself. It's built in steps:
- **4a-1:** the release intake and its check (#172);
- **4a-2:** the kit's identities and access: the SPs, cap-ci in admins, the admin's run-as role, the grants, cap-trial's secret;
- **4a-3:** the environment's inputs (`config/<env>/`: kit.yaml, the coding-agent config, the kill switch and the client pins), and
  the first plan as cap-ci. It follows PR-2a-1b, which makes cap-deploy take that folder (`--config`) in place of `--kit-yaml`;
- **4a-4:** the pre-flight checks, and quickstart step 1's grants that a metastore admin makes, the trace table's included;
- **4b:** starting cap-deploy and watching it.

The code is `ops/bootstrap.py` (Databricks notebook source), under the "kit operations" custom-code exception, with tests in
`ops/tests/test_bootstrap.py` run by `ops-tests.yml`.

## PR-4a-1: the release intake and its check
**Modes.**
- `check` (the default) only reads.
- `prepare` creates `<catalog>.cap_ops` and its volume `releases`, through the SDK's `schemas.create` and `volumes.create`, never
  SQL. Both are the admin's, and one that someone else owns stops the run.

`prepare` then checks the zip the admin uploaded there against the anchor the admin typed. It stores the checked copy, with
cap-deploy's wheel built from it, in `releases/<anchor>/`.

**Widgets:**
- the mode;
- the catalog, pre-filled with the workspace's default catalog (`metastores.current`);
- the release anchor, which is MANIFEST's SHA-256 from `cap-kit-<sha12>.manifest.sha256` on the release page.

**Why a volume, uploaded by hand.**
- A Workspace import with `format: AUTO` unpacks a `.zip` as an archive (seen 2026-11-22).
- Serverless can't read `/Workspace` files reliably on a new workspace (`docs/evidence/m15-evals-from-volume.md`).
- The Catalog Explorer upload is the Files API, which stores the bytes as they are.

**The trust chain**, with nothing from the zip run before the anchor vouches for it:
1. **The upload** is found by its content: the uploaded `.zip` whose MANIFEST hashes to the typed anchor, never by its file name.
   - Two uploads that claim the anchor stop the run.
   - The notebook never shows an uploaded zip's anchor, so the one the admin types can only come from the release page.
2. **MANIFEST** must hash to the anchor, read again from the local copy the rest of the check uses.
3. **The verifier:** MANIFEST's one line for `evals/harbor/build_wheel.py` must match that file's bytes. Those bytes are compiled
   from memory and run, so the code that runs is the code that was hashed.
   - It's the one piece of the zip that runs before the whole release is checked: the release's authenticity, not yet its
     completeness.
   - It runs in the notebook's process, with the admin's credentials, as the notebook itself does.
4. **The whole release:** that `build_wheel.py` runs `unpack_release` (the stored names) and `verify_release` (the anchor, every line,
   every file, nothing unlisted, COMMIT). Any refusal stops the run, with its message.
5. **The notebook:** its own source, exported through the Workspace API from its own path, must equal the verified release's
   `ops/bootstrap.py`, ignoring CRLF and the last newline.
   - This is a check against mistakes, such as a notebook imported from another release. It isn't a security check: whoever could
     change the notebook could change the check.
   - The root of trust for the notebook is where the admin downloaded it from.
   - When the source can't be read, the row says so and the run goes on.
6. **cap-deploy's wheel** is built by the release's own `ops/build_ops_wheel.py`, which step 4 covered. It runs in a subprocess, with
   `python -I` and PATH as its whole environment.
   - The same release builds a wheel with the same members, so there's no second artifact to upload or check.
   - The wheel's own bytes depend on zlib. Its RECORD, which lists every other member's SHA-256, doesn't. So the comparable value is
     the RECORD's SHA-256, which the notebook shows on the wheel's store row, together with its Python and zlib versions in the exit
     value.
   - Since this PR, release.yml no longer publishes the wheel. Its check job builds it as a test and shows, in the job summary, the
     RECORD's SHA-256 (`unzip -p <wheel> '*.dist-info/RECORD' | sha256sum`), the file's SHA-256, and the runner's Python and zlib.
7. **Storing:** the checked bytes go to `releases/<anchor>/cap-kit-<commit12>.zip`, with the name taken from the verified COMMIT,
   and the wheel goes beside it. Each file is read back and re-hashed.
   - A stored copy with the same bytes is ALREADY.
   - Other bytes are REPLACED with the checked ones. cap-deploy checks the zip against the anchor again at run time, because cap-ci,
     with MANAGE on the catalog, could change the volume.

Every failure ends in a named STOP row, and the rows are printed on every path. The run's exit value (`dbutils.notebook.exit`) is
the same rows as JSON, plus each stored file's SHA-256 and the Python and zlib versions.

**The SDK:** the notebook's first cell installs `databricks-sdk==0.168.0` and restarts Python. ops-tests.yml installs the same
version, and a test keeps the two equal.

### Tests (`ops/tests/test_bootstrap.py`, 29)
They run against a release of this tree (ops/tests' `kit` fixture), with the workspace faked: the volume is a folder, and every
client write is recorded. ops-tests.yml runs them twice:
- on Ubuntu 24.04's Python 3.12, with the rest of `ops/tests`;
- on Ubuntu 22.04's Python 3.10, because serverless notebooks ran the bootstrap on Python 3.10.12 (the proof below), not on the
  3.12 of cap-deploy's Job environment.

They cover:
- check writes nothing;
- prepare makes exactly the schema and the volume, then stores the release and a wheel equal, member for member, to
  build_ops_wheel's, with the RECORD SHA-256 release.yml computes;
- a second prepare changes nothing;
- a changed stored copy is replaced;
- the release is found by content, and its anchor is never shown;
- refusals:
  - a changed shipped file;
  - an unlisted file;
  - a duplicate MANIFEST entry;
  - a duplicate verifier entry;
  - a changed verifier, which never runs (a marker file);
  - a verifier that isn't Python;
  - a wheel build that fails, and one that hangs;
  - a read-back that differs;
  - a non-folder in the release folder's place;
  - a notebook from another release;
  - a non-admin;
  - a volume someone else owns;
  - a missing catalog, and an unreadable one;
  - any other workspace error;
- the self-check allows the export's line endings, and an unreadable source is said and skipped;
- a symlinked upload isn't read.

### Smoke run (2026-11-22, `harness-deployment-v4`, as Austin; a temp-commit release, not a proof)
Run before the review, to answer what the code assumes about serverless notebooks:
- `cap_ops` didn't exist before.
- `prepare` with no anchor (run `101965326299926`) created only `cap_ops` and `releases`.
- `check` with the anchor (run `1113786123993537`): release OK (706 files), notebook OK, both stores TODO. The volume afterwards held
  only the upload.
- **The `%pip` cell, then a `# MAGIC %python` cell calling `dbutils.library.restartPython()`:** runs in a job run. Keeping the restart
  in a magic cell keeps it out of the module the tests import.
- **`dbutils.notebook.entry_point…notebookPath()`:** works.
- **The Workspace export:** the SOURCE export of the notebook, imported with the CLI as SOURCE, is byte for byte the release's file.
  A UI import may differ, so the comparison ignores CRLF and the last newline.
- Each run took about 45 s.
- These answers hold for this one workspace; clean room 4a is the next fresh one they meet.
- The upload and the imported notebook were deleted afterwards, and the deletion checked.

### Proof on the PR head (2026-11-22, `harness-deployment-v4`, as Austin; PR #172)
Each release was written locally by the reviewed checkout's `build_wheel.py --write-release`. Its notebook was imported from that
release, and its zip was uploaded with the Files API. Every run was a one-time notebook task on serverless, which ran Python 3.10.12
with zlib 1.2.11.

1. **Intake, on the release of head `9a84048`** (anchor `8bfe93b0064d865503e126be5558404ca3d6631a875f11edfa33fb50218d6bbc`,
   707 files). Run `1030603586997793`: check, prepare, prepare.
   - check: release OK, notebook OK, both stores TODO.
   - The first prepare: both stores DONE, in `releases/8bfe93b0…/`.
   - The second prepare: both ALREADY. It rebuilt the wheel, and got the same bytes.
2. **Two refusals.** Each was the head's release with the original MANIFEST and one file changed. It was the only upload in the
   volume's top level: the good upload had been removed. Item 1's stored copies stayed in `releases/8bfe93b0…/`.
   - A changed `ops/cap_kit_ops/deploy.py` (run `1104604828919271`): STOP, "the release doesn't check out: build_wheel:
     ops/cap_kit_ops/deploy.py doesn't match MANIFEST's SHA-256: the file changed after the release was made".
   - A changed `evals/harbor/build_wheel.py`, with `raise SystemExit('the planted verifier ran')` as its new first line (run
     `48332268354414`): STOP, "the release's evals/harbor/build_wheel.py isn't the one its MANIFEST lists".
     - What's observed: the run returned its exit value, ending in that STOP.
     - What's inferred from the code path: had the planted line run, its SystemExit would have escaped main() (the exec sits outside
       check_release's `except SystemExit`). The run would then have ended after the printed rows, with no exit value. So the line
       never ran.
   - Neither stored anything.
   - `releases/8bfe93b0…/` was downloaded before the first refusal and after the second (`databricks fs cp -r`, then `shasum -a 256`
     on each file). The two lists were equal: zip `abd493dc…`, wheel `2fb82836…`.
3. **Intake again, on the release of head `6a24577`** (anchor `568a7897eb866bea982af2a9a8b4c0aa4e1a1b20b2830e9d8392ec26b3eafc43`,
   707 files). It differs from `9a84048` only in ops-tests.yml and release.yml: the notebook is byte-identical, and the anchor differs
   because those files are in the release. Run `92909548721561`: check, prepare, prepare gave TODO, then DONE, then ALREADY.
4. **The wheel against release.yml's build.** On a pull request, release.yml builds the merge commit (`826f270`), not the head, so
   the comparable release is that commit's. The notebook ran prepare on it (run `504326148287379`). CI's side is release.yml's check
   job on `6a24577`'s pull_request run, GitHub Actions run `45013629723`, read from its Summary step's log line:

   | | the bootstrap (serverless) | release.yml's check job |
   |---|---|---|
   | Python, zlib | 3.10.12, 1.2.11 | 3.12.3, 1.3 |
   | release anchor | `bab65fa3d7b6af2d10fbf931f78326765b0eb32b7766a68467cfcf1c7a8e19fb` | the same |
   | wheel RECORD SHA-256 | `2e14c98e99268c7dc828882455d9f364b404c4406e00d2f54a947583d703c4a5` | the same |
   | wheel file SHA-256 | `53afb336d57b061726676a93e9991b0ad279c26e4e94a121c58a08eb79a3d8f1` | the same |

   - The RECORD hashes are equal, which is the pass condition.
   - The file bytes were equal too, in this one observation (zlib 1.2.11 against 1.3). That's not a guarantee: file bytes depend on
     zlib, which is why RECORD is the comparison.
   - A second pair, for `9a84048`: the serverless build (item 1) and a local build on macOS (Python 3.12.5, zlib 1.2.13) gave the same
     file (`2fb82836…`) and RECORD (`e9c1c1d2…`).
5. **CI at the final head `bb0aa75`:**
   - ops-tests run `45014039642`: both jobs passed, `test` (Python 3.12) and `bootstrap-on-python-3-10`. The 3.10 job also passed at
     `6a24577` (run `45013629623`).
   - release: run `45014039676` (pull_request) and run `45014035572` (workflow_dispatch on the branch) passed.
   - config-check: run `45014039632` passed.
6. **Not shown here: cap-deploy's own Python.** The notebook builds cap-deploy's wheel on Python 3.10, but the wheel declares
   `Requires-Python: >=3.12`. So the cap-deploy Job that PR-4b creates must pin a serverless environment with Python 3.12, as
   PR-2a-1's dev runs did (`environment_version` 4).
7. **Afterwards:** the uploads, the stored copies of all three releases, the tampered zips and the imported notebook were deleted, and
   the deletion checked. Only `cap_ops.releases`, empty and the admin's, stays for 4a-2.

## PR-4a-2: the kit's identities and access
With the release checked, `prepare` makes what cap-deploy's first run needs, and deploys nothing. `check` reads the same state, and
says what `prepare` would do.

**The account ID** names cap-ci's rule set.
- Its source is the workspace's `/.well-known/databricks-config`. SDK 0.168.0's `Config()` fills `config.account_id` from it at
  init, when it has the host then (databricks-sdk-py `config.py:329`, `639-680`; a failure is logged as a warning).
  - **On a serverless notebook, `WorkspaceClient().config.account_id` was empty** (the proof's first run, 2026-11-22), though the
    same SDK filled it on a laptop.
  - The run's exported output holds no "Failed to automatically resolve config from host metadata" warning. So the SDK's fetch most
    likely never ran: the notebook's client gets its host from the runtime only after init. That's inferred, not shown.
  - So the notebook reads the endpoint itself through the client when the SDK's value is empty. It's the workspace's own host,
    which gets the notebook's credentials on every call anyway; the SDK's unauthenticated `get_host_metadata` is marked
    experimental. The scratch workspace's endpoint answered `account_id`.
  - When it can't be read, the STOP names the error's class, and the widget takes over.
- The account widget is the fallback. A widget value that disagrees with the workspace's, or a record from another account, stops the
  run.
- The source used is recorded.

**The record:** `releases/config/<env>/identities.json` holds the account ID and its source, plus each SP's application ID and SCIM ID.
- Only the admin writes there.
- It's written as each SP is made, so a stopped run keeps what it created.
- It's rewritten only when it changes.

**The service principals** `cap-ci`, `cap-probe`, `cap-eval` and `cap-trial` are found by exact display name.
- **One the record names:** ALREADY. Both its application ID and its SCIM ID must match the workspace's. The record sits in a volume
  that cap-ci's catalog MANAGE could change, and the SCIM ID is what the admins add and the secret mint act on.
- **None of that name:** it's created and recorded. The creator becomes its Manager.
- **One of that name the record doesn't name** (someone else's, or a lost record): the run stops, showing its application ID. It's
  adopted only when the admin types that ID into the adopt widget.
- **Stops for a mismatch:** two of a name, a recorded one that's gone, or a recorded ID that isn't the named one.
- **Races:** SCIM can lag a create, and two prepares can run at once. Either way the next run stops on "2 named" or "exists that this
  notebook didn't create", or, with the record intact, on "deleted or renamed". So a duplicate is never silent, but it's cleaned up by
  hand.

**cap-ci's access:**
- **The admins group:** SCIM PATCH add, then read back. Terraform's coding-agent config PATCH and grants need this, as on dev.
  - The record notes whether this notebook added cap-ci ("added", saved before the PATCH) or found it already there ("found").
  - Only an adopted cap-ci can already be a member. That membership shows as FOUND on every run, never as ALREADY, so it's never
    silently taken over.
- **The admin's `roles/servicePrincipal.user` on cap-ci**, so the admin can submit runs as cap-ci. In 4a, the admin's `run_as` is the
  approval, until PR-2b's approvals table.
  - The rule set is read, merged and written back with its etag, so every rule already there (the creator's Manager rule) stays.
  - The principal is `users/<email>`, the form dev's Terraform already applies on cap-eval's rule set
    (`infra/terraform/workspace/main.tf`, `eval_job_deployers`). No Terraform manages cap-ci's rule set.
  - A moved etag is retried, up to three times.
  - A refusal is a named STOP.
- **Catalog grants:** USE_CATALOG, USE_SCHEMA, CREATE_SCHEMA and MANAGE, as on dev.
- **READ_VOLUME on `cap_ops.releases`:** cap-ci's catalog-wide USE_SCHEMA already reaches `cap_ops`. Its catalog MANAGE could grant
  it more, so this is a guard against mistakes, not a boundary. cap-deploy checks the release against the anchor at run time.
- **All grants use the raw permissions API** (`GET`/`PATCH /api/2.1/unity-catalog/permissions/<securable>/<name>`, privileges as
  strings), and each is read back. SDK 0.168.0's `Privilege` enum has no READ_SECRET, and its `PermissionsChange` refuses strings.

**cap-trial's secret**, in `<catalog>.cap_secrets` (admin-owned, created through the API):
- **Minting:** `service_principal_secrets_proxy.create` on cap-trial's SCIM ID, lifetime 90 days. One token is minted with the new
  secret (M2M, retried for up to 60 s) before `secrets_uc.create_secret` stores it.
  - The UC secret's comment carries the SP secret's ID and expiry.
  - **If anything fails**, the create included (it may mint before it fails), every one of cap-trial's SP secrets that wasn't there
    before is deleted. The STOP names only the error's class, since an SDK error can carry the response body.
  - Any unexpected error anywhere in the notebook is a STOP showing only its class.
  - **Two residuals**, both narrow and never silent:
    - the cleanup deletes every new secret it sees, so a second prepare running at the same time can lose its own; that run then
      reports a FIX or a STOP;
    - the list after a failed create can lag, so a secret minted just before the failure can be missed and left live, unrecorded. The
      STOP says to delete cap-trial's secrets created just then, by hand.
- **The value** sits only in that function's locals and the one `create_secret` call: no row, printed output, exit value or record
  holds it.
- **A secret already there is kept while it's live:** the SP secret its comment names must be among cap-trial's, with more than 14 days
  left. Otherwise it's a FIX row naming the rotation (delete the UC secret, and the next prepare mints a new one), never a silent skip.
- **cap-eval** gets USE_SCHEMA on `cap_secrets` and READ_SECRET on the secret (`secret` securable). That's the permanent grant since
  M16 PR-G2b. On dev only `grant-cap-eval-trial-secret.sh` (the CLI) has made it before.
- **Unverified:** whether cap-ci's catalog MANAGE lets it grant itself READ_SECRET on the secret. Source doesn't say, so it's assumed
  possible. cap-ci is a workspace admin, as on dev.
- **Who acts on expiry:** nothing alerts on this secret yet; the command center's "needs you" queue and the rotation cell come later.
  The reminder is the FIX row that a `check` run shows from 14 days before expiry. The admin acts on it by deleting the UC secret and
  running `prepare`.
  - On the scratch workspace, the proof's secret expires 90 days after minting. It's removed with the rest after PR-2a-3c, well
    before that.

**What a removal takes away** (written down now, so the removal after PR-2a-3c can be checked against it):
1. **The four SPs**, by the SCIM IDs in `releases/config/<env>/identities.json`. Deleting cap-trial also deletes its SP secrets.
2. **cap-ci's membership of `admins`**, if the record says "added".
3. **The admin's `roles/servicePrincipal.user` rule** on cap-ci's rule set. It goes with cap-ci.
4. **cap-ci's catalog grants:** USE_CATALOG, USE_SCHEMA, CREATE_SCHEMA and MANAGE.
5. **`<catalog>.cap_secrets`**, with `cap_trial_oauth`. cap-eval's USE_SCHEMA and READ_SECRET go with them.
6. **cap-ci's READ_VOLUME on `cap_ops.releases`**, then `cap_ops` itself, with the releases and the record.

### Tests (`ops/tests/test_bootstrap.py`, 52 in all, 23 of them for 4a-2)
They use the same faked workspace, extended with SCIM, the rule sets, the permissions API, UC secrets and the SP secrets proxy. A new SP
gets its creator as Manager. They cover:
- **The first prepare:** every step DONE, with the rule set keeping the Manager rule; each grant exactly as listed; the secret stored
  once, with its expiry and SP secret ID in its comment; the record equal to the SPs made.
- **Idempotence:** a second prepare writes nothing, record file included, and check writes nothing in either state.
- **The secret shows nowhere:** not in the printed output, the exit value or the record, and stored only in `create_secret`. A probe
  that put the value into a row made this test fail.
- **Failure around the mint:** a token check that fails, a store that fails, or a create that fails after minting (the last two with
  an error text holding the value) each delete what was minted and show nothing. The next prepare mints anew. An unexpected error
  holding the value shows only its class.
- **A changed record:** a SCIM ID that isn't the workspace's stops the run before any step uses it.
- **The admins mark:** it's saved before the PATCH, so a PATCH that fails once leaves "added" behind, and the next prepare finishes.
- **A kept secret:** 60 days left is ALREADY; 10 days or expired is FIX; a named SP secret that's gone is FIX, and its grant is still
  checked.
- **Adoption:** someone else's SP stops the run, and SPs created before the stop are kept. Typing its ID adopts it without a duplicate.
  A recorded SP that's gone, two of one name, or another one in the recorded one's place each stop the run. An adopted cap-ci already
  in admins shows FOUND on every run.
- **The account ID:** with the SDK's value empty (as on serverless), the endpoint's is used and recorded. A widget that disagrees stops
  before any SP is made. No ID anywhere stops. The widget alone is used and recorded.
  A record from another account stops.
- **The rule set:** another user rule is kept, the admin is appended, and one moved etag is retried. A refused update stops.
- A bad environment name stops, and API times parse with or without fractions.

All 52 also run on Python 3.10.

### Proof on the PR head (2026-11-22, `harness-deployment-v4`, as Austin, with his go; PR #173)
**Setup.** Each run was a one-time serverless notebook task (Python 3.10.12), on the release of the head named. The state was read
before and after with a read-only SDK snapshot as Austin: the SPs, the admins membership, cap-ci's rule set and etag, the four
grants, the UC secret's metadata (never its value) and cap-trial's SP secret list.

**Before:** no `cap-*` SP, grant or secret existed. `cap-probe` was then created by hand (SCIM `72063026075902`), outside the
notebook, so the adoption rule had an SP it didn't make.

1. **Head `91bbba8`** (run `178096800442925`): STOP, "the workspace didn't say its account ID", before any SP step. On a serverless
   notebook `config.account_id` is empty, which led to the endpoint read above (`5a06642`, then `323d440`).
2. **Run A, head `5a06642`** (`950720343400020`):
   - account OK, from the workspace's host metadata;
   - `cap-ci` DONE;
   - then STOP: "a service principal named cap-probe exists that this notebook didn't create (application ID f6b2b6b1-…)".

   cap-ci's rule set then held one rule, the creator's (Austin's) `servicePrincipal.manager` (etag `1795371494872000`).
3. **Run B, same head, adopt = cap-probe's ID** (`670286990390216`): `cap-probe` ADOPTED; then DONE for `cap-eval`, `cap-trial`,
   admins, run as, the catalog grants, `cap_secrets`, the secret, and cap-eval's two grants and cap-ci's READ_VOLUME.
4. **Run C, head `323d440`, prepare again** (`528900398823855`): every identity step ALREADY. The record and the state carried over
   a code change.
5. **Run D, same head, check** (`728991340999174`): no TODO, DONE, FIX, FOUND or STOP row.

**Writes nothing, shown by state:** the snapshots after B, after C and after D are equal: the SPs, membership, rule set with its
etag, grants, secret metadata and SP secret list.

**The state read back:**
- **SPs:** one each, cap-ci `77399973645824`, cap-probe `72063026075902`, cap-eval `77271662492013`, cap-trial `73572619788382`.
  Only cap-ci is in admins.
- **cap-ci's rule set:** Austin's Manager rule kept, and Austin's `servicePrincipal.user` added (etag `1795371634753000`).
- **Grants:**
  - cap-ci: CREATE_SCHEMA, MANAGE, USE_CATALOG and USE_SCHEMA on the catalog, and READ_VOLUME on `cap_ops.releases`;
  - cap-eval: USE_SCHEMA on `cap_secrets`, and READ_SECRET on `cap_trial_oauth`. This is the first READ_SECRET grant made outside
    the CLI script.
- **The UC secret** `cap_secrets.cap_trial_oauth` expires 2027-02-20T18:20:35Z, and the read returned no value. Its comment carries
  only cap-trial's application ID, the SP secret's ID and that expiry.
- **cap-trial's SP secrets:** exactly one, ACTIVE, with that ID and expiry.

**The value shows nowhere:** Databricks documents OAuth secret values as starting with `dose`, a string that appears nowhere in the
notebook, its tests or SDK 0.168.0. That prefix appears in none of the exported outputs of runs A, B,
C and D (`jobs export-run --views-to-export ALL`, with the notebook model decoded, about 170 KB each). It's also absent from their exit
values and from every snapshot.

**Afterwards:**
- Removed, and the removal checked: the uploads, the four stored releases and the imported notebook.
- Left for 4a-3 and PR-2a-3:
  - the four SPs, cap-ci's admins membership and the run-as rule;
  - the grants;
  - `cap_secrets` with the secret;
  - `cap_ops.releases`, holding `config/prod/identities.json`.
- These go after PR-2a-3c, by the removal list above, by these SCIM IDs.

## PR-4a-3: the environment's inputs
After the identities step, `prepare` writes `releases/config/<env>/`: the four files cap-deploy's `--config` takes (PR-2a-1b). It deploys
nothing.
- **The source:** they're rendered from the verified release's `config/dev/` by the quickstart's step 2 (`docs/quickstart.md`), in
  Python.
- **When it runs:** the identities step now runs inside the release check's block, so the verified release is still there, and it
  hands its record to this step.

**The render:**
- **`coding-agent-config.json`:**
  - dev's text, with dev's catalog and host (read from `config/dev/kit.yaml`) swapped for this workspace's: the quickstart's perl;
  - then its jq: each agent's `models.model_services` keeps only `<catalog>.cap_gateway.coding_(default|fast|codex)`;
  - a `default_models` value naming another model goes to `coding_fast` (`default_haiku_model`) or `coding_default`, keeping its
    `catalog.schema.` prefix;
  - an agent without a config gets a null one, as jq's `|=` does.
- **`kill-switch.json`:** `{"killed_model_services": []}`, in dev's format. The quickstart now writes it explicitly too, rather than
  keeping dev's copy: if dev's list were ever non-empty, the copy would kill those services in the new environment. That block is the
  only change to the quickstart.
- **`client.json`:** dev's pins as they are. No dev identifier is in the file. A row lists every pin, since this environment's
  developers will run exactly those.
- **`kit.yaml`:** the quickstart's heredoc, line for line:
  - this workspace's catalog, host and workspace ID;
  - the identities record's account ID and four application IDs, plus `kit_folder` = `/Workspace/Users/<cap-ci application ID>`;
  - the warehouse widget, which must be typed: an empty one stops the run, listing the warehouses the admin can see, so the kit's
    views and alerts never land on a warehouse picked for them;
  - the admin as admin user, alert address and both reviewers, and in `obs_readers`, `eval_readers` and `secret_recorders`;
  - the developers widget (defaulting to the admin) as `model_service_users`;
  - `eval_job_deployers: []`;
  - a quote, a backslash or any control character in a value stops the run;
  - in dev's config, a model entry that isn't a name stops the render.

**The trace table is never filled in automatically.**
- A workspace's tracing config can name another team's table. On the scratch workspace it names `uaigw_shared_traces.traces`, a shared
  FE catalog. The kit's views (`trace_views.tf`) would copy its prompts and replies into kit views that cap-eval and the transcript
  readers can see.
- So the detected table is only shown, and `kit.yaml` carries `terraform.trace_table` only when the admin types one. An unreadable
  tracing config is named in the row by its error's class.
- With none typed, the key is left out, never written as `""`. An empty value would plan (kit.tf coalesces it to a placeholder) and
  fail only at apply. A missing key fails Terraform's plan, naming it. A FIX row says so.
- A core plan doesn't read it. Setting it up is PR-4a-4, before PR-2a-3a.

**Confirming:**
- Before the coding-agent config is first written, a render that drops a model or remaps a default stops the run. It lists each change
  (on dev's config: `coding_opus` dropped, and `default_opus_model` remapped to `coding_default`), with the client pins.
- The run goes on only with `confirm` = `yes`.
- `check` shows the same list as INFO and writes nothing.

**Storing:**
- absent: DONE, read back;
- the same bytes: ALREADY;
- anything else: KEPT, never overwritten. An admin's edit stays; deleting the file re-renders it.
- The exit value carries each file's SHA-256: the stored bytes for a KEPT or ALREADY file, since those are what cap-deploy reads.

### Tests (`ops/tests/test_bootstrap.py`, 71 in all, 19 for 4a-3)
- **The render is the quickstart's step 2.** The test runs the quickstart's own four blocks with bash, jq and perl in a temp folder,
  each block found by its first line, which must occur exactly once. The notebook's files must equal theirs: kit.yaml, kill-switch.json
  and client.json byte for byte, and the coding-agent config as JSON.
- **The model filter is the quickstart's jq on every branch:** a synthetic config through the jq block and through the notebook. Dev's
  own config doesn't reach the Haiku remap, so this covers it.
- **Mutation probes.** These failed the goldens: dropping `codex` from the service pattern, remapping Haiku to `coding_default`, losing
  the `catalog.schema.` prefix, and changing `eval_job_deployers`. A probe on the Haiku remap passed the dev-only golden; that led to
  the every-branch test.
- **Real Terraform:** bundle-vars, read with the real `terraform console` as cap-deploy reads it, finds no problems in a rendered
  `config/prod/` (target `kit`).
- **The notebook:**
  - the confirm stop, then DONE with `confirm=yes`, then ALREADY;
  - an edited kit.yaml KEPT, with the exit value giving the stored file's hash;
  - the warehouse typed, never defaulted;
  - control characters refused in kit.yaml values;
  - a non-name model entry stopping the render;
  - an unreadable tracing config named in the row;
  - the trace table: left out with a FIX row naming the detected table, and in when typed;
  - a bad trace table or an unknown warehouse stops the run;
  - `check` writes no input.
- ops-tests.yml prints the jq, perl and bash versions before its tests, on both jobs.

All 71 also run on Python 3.10 (the real-Terraform one only where Terraform is on PATH).

### Proof on the PR head (2026-11-23, `harness-deployment-v4`, as Austin, with his go; PR #176)
This was the release of head `8d87c62` (anchor `4361b38a…`, 708 files), on top of 4a-2's identities.

**1. The notebook** (run `914111707048544`, three prepares in a row; serverless, Python 3.10.12):
- **No confirm:** the account ID was found, every identity was ALREADY, and then the run stopped. It listed "CODING_AGENT_CLAUDE_CODE no
  longer lists …cap_gateway.coding_opus" and the remap of `default_opus_model`. Nothing was written.
- **`confirm=yes`:** the changes row was OK, and the four inputs were DONE in `cap_ops.releases/config/prod/`.
- **Again:** all four were ALREADY.
- **Every run:**
  - the trace table was FIX, naming the detected `uaigw_shared_traces.traces.unity_gateway_otel_spans`, and kit.yaml left the key out;
  - the client-pins row listed dev's `ug` v0.2.1 and the others.
- **The tracing config's shape**, the open question in design rev 4, is confirmed live. The notebook's
  `GET /api/ai-gateway/v2/tracing-config/workspace/<id>` (run `914111707048544`) answered `enabled`, `catalog_name`, `schema_name` and
  `table_name_prefix`, which built that table name. A read-only CLI read of the same endpoint (2026-11-22) gave `enabled: true`,
  `catalog_name: uaigw_shared_traces`, `schema_name: traces`, `table_name_prefix: unity_gateway` and `inherited: false`.

**2. One plan-only cap-deploy run of core as cap-ci** (run `771082523422053`): Austin submitted it with `run_as` cap-ci, in serverless
environment 4, with the wheel and zip the bootstrap stored in `releases/<anchor>/`. It ran
`--env prod --mode plan --stages core --config /Volumes/<catalog>/cap_ops/releases/config/prod`, and ended SUCCESS.
- **The path it took:** `--config` (PR-2a-1b's first real use).
- **Its rows, in order:**
  1. `start`, identity cap-ci (`316c2876-…`);
  2. `release` 708 files, commit `8d87c62`;
  3. `config`, the four files from the folder;
  4. `tools`: CLI 1.26.0 and Terraform 1.17.1, each checked against `cap_kit_ops/tools.json` (`ce3dad5ab0aa…`, `4638628058e7…`) before
     use. A mismatch stops the run with "<tool> <version>: the download from <url> doesn't match the pinned SHA-256";
  5. `values`, target `kit`, with problems empty (any problem would have refused the run here);
  6. `core_validate` ok;
  7. `core_plan`: **20 to add, 0 to change, 0 to delete, 0 unchanged**, and no delete or recreate. The resources include the Lakebase
     project `cap_tfstate_project`, the `cap_*` schemas, the `cap-evals` warehouse and its permissions, and the volumes and their
     grants.
- There's no `cap-evals` lookup in core, as expected.
- **No token-like string** (JWT, dapi, dkea, dose) is anywhere in the run's output.
- **Afterwards:** the validate had made `/Users/<cap-ci>/.bundle/cap-core/prod/files`, empty. It was deleted and the deletion checked.
  cap-ci's home keeps only the platform's own `.db_internal` and `.conversations`, made at its first use.

**What this run doesn't show:** `--stages core` plans core only, so it's not an install check.
- The terraform stage would fail its plan on this environment by design, naming `terraform.trace_table` (kit.tf:51, outputs.tf:51-52),
  until a trace table is typed: the FIX above, decided in PR-4a-4 before PR-2a-3b.
- admin, telemetry and evals need core deployed first (the `cap-evals` lookups, the Lakebase project).

**Left for PR-2a-3a:**
- the identities (4a-2) and `cap_ops.releases/config/prod/`, with the four inputs and `identities.json`;
- the release copies and the imported notebook were removed after this record (checked). PR-2a-3a's proof re-runs `prepare` on its own
  release, which stores that release and its wheel again in `releases/<anchor>/`.

## PR-4a-4: the pre-flight checks and step 1's grants
With the release checked, the notebook runs `docs/prerequisites.md`'s pre-flight checks, in `check` and `prepare` alike, and reads
only. After the identities step, `prepare` makes the grants of quickstart step 1 that a metastore admin makes, each only where it's
missing. It deploys nothing.

**The checks** (`preflight`):
- **The words come from the release's doc.** The table's "good answer" and "if the answer is wrong" columns are read at run time from
  the verified release's `docs/prerequisites.md`, its "Pre-flight checks" section only. The first line of a check that isn't good shows
  them, once per check. A table whose checks aren't 1 to 16 stops the run: the notebook and the doc are the same release's.
- **One row per line the doc's block prints** (a loop's line once per item: 36 rows with a trace table typed), each judged as the
  block's jq judges it, with the block's own lists (6 previews, 6 models, the 2 system schemas). A refused call is a FIX row naming the
  error's class and its first line, never a stop.
- **Where the notebook differs from the block, and why** (the doc's table says so where it matters):
  - **1:** the notebook has already stopped for a non-admin, so this row is always OK.
  - **2:** each preview with its title from `list_workspace_settings_metadata` (clean-room row 4), whose pages stop once the six are
    found; the key when there's no title.
  - **3:** the notebook's own `cap_ops` and `cap_secrets`, owned by the admin, aren't counted: they must exist before the release can be
    uploaded. Every other schema counts, a `cap_*` one of this install's cap-ci included. The doc now does the same: its block's two
    schema lines exempt those two when `KIT_ADMIN_EMAIL` owns them, and its row says so; a test runs those two jq programs on the
    notebook's listing and requires the notebook's answers. Before, the block run after the notebook would have listed them. A catalog
    without a `default` schema has no tables in it. A re-run after cap-deploy's first deploy will count the kit's own schemas: that's for PR-2a-3a
    or PR-4b to settle, not decided here.
  - **INFO, not FIX:** check 5, which the doc's row calls informational; check 6's `published`, which the doc's good-answer column allows
    with a note; check 16's `false`, which the doc treats as a branch (a metastore admin makes the grants); and check 9. The doc's row 9
    now says an allow list doesn't block the bootstrap notebook or cap-deploy's plan, which run on serverless in the workspace. 4a-3's
    proof ran both there with the FE-managed `ALLOW` list on: the notebook (run `914111707048544`) and cap-deploy's plan-only run as
    cap-ci (run `771082523422053`), whose CLI calls reached the workspace's API. The list's `created_at` and `updated_at` are both
    `1795340708702`, before those runs started (`1795410751651`, `1795410891927`), and it's enabled. An apply hasn't run yet; that's
    PR-2a-3a's, and the row says only "plan" until then.
  - **8 and 14:** cap-ci's own access once the record names it, `account users`' before then, as the block does. Otherwise a grant
    made to cap-ci would leave the check false forever. Like the block's jq, these ask for SELECT (or ALL_PRIVILEGES), and so does 15.
    The grants step uses quickstart step 1's fuller list, so a pre-flight OK can still be followed by a DONE that adds USE_SCHEMA.
  - **10:** `sandbox.list_sandboxes(page_size=1)`, one page (`GET /api/2.0/sandboxes`). The S-G prototype's `/api/2.0/lakebox/...`
    path is not used.
  - **14:** the trace table is the one typed in `trace_table`, never the detected one (4a-3). Its four rows are the block's: the name,
    the table found, cap-ci reads it, and the `cap_*` count in its catalog.
  - **The pre-flight reads the state before the grants**, as the doc's step 0 does. In a prepare that grants, check 8's FIX comes before
    the DONE that settles it, and the next run shows OK.
- **A fact found while porting it** (read-only, `harness-deployment-v4`, 2026-11-23): `GET /api/2.1/unity-catalog/effective-permissions/
  <type>/<name>?principal=<cap-ci>` counts the principal's groups. Asked about cap-ci, it answered with `account users`' grants (the
  rows name `account users`), and cap-ci has no direct grant there. So the notebook asks about cap-ci directly.

**The grants** (`step1_access`), each read first by the effective-permissions API, made only for what's missing, and read back:
- cap-ci: USE_SCHEMA and SELECT on `system.ai_gateway` and `system.billing`, which the T0 views read. **These are metastore-wide:**
  cap-ci reads every workspace's rows in them, not only this one's, and the row says so.
- cap-ci: USE_CATALOG, USE_SCHEMA and SELECT on the typed trace table's catalog, schema and table.
- the admin: USE_SCHEMA and SELECT on `system.lakeflow`, for the command center's Job runs (quickstart step 6).
- **A grant the admin can't make, or whose state the admin can't read,** is a FIX row with the exact `databricks grants update` for a
  metastore admin or the owner. The run goes on.
- **A trace table in another catalog waits for confirm**, since the kit's views copy that table's prompts and replies (this workspace's
  requests only) into kit views others read.
  - Its grants are TODO, "waits for confirm"; the others are still made.
  - The run then stops once, before any input is written, listing those grants with 4a-3's config changes when there are any. So a
    `yes` is never given for a change no stop listed, and a stop leaves `releases/config/<env>/` as it was.
  - `check` shows the same listing as INFO. With nothing to grant, nothing is asked.
  - The confirm widget is 4a-3's, now labelled for any change the notebook lists. A `yes` left in it from an earlier run accepts both
    without a stop, and the DONE rows show what was granted.
- **Never system.ai.** `grant` refuses `system.ai` and anything under it, in any case (`System.AI` too: Unity Catalog names are
  case-insensitive).
- **A new refusal, decided here:** a trace table anywhere in the `system` catalog, not only `system.ai`, stops the run before anything
  reads it, whether or not a grant is needed. The trace table is the one the workspace's tracing writes to, which is never a system
  table, so this only turns a typo into a stop.
- **A typed trace table that doesn't exist** stops the run before any grant on it: "check the trace_table widget".

**The shared trace table on `harness-deployment-v4`** (Austin, 2026-11-23: "we can access it. this is at an account level so it's going
to be constantly changing but we can give access to it ourselves", then "yes use that trace table and continue the PR"):
- The workspace's tracing writes to `uaigw_shared_traces.traces.unity_gateway_otel_spans`, an account-level table owned by another
  team. Austin's exception lets the kit use it there and grant access to it, with the grants revoked at cleanup.
- **Why it's safe for the kit's views:** `agent_turns` inner-joins every span to `cap_obs.gateway_requests`
  (`infra/terraform/workspace/traces/agent_turns.sql.tftpl:65`), which keeps only this workspace's requests (`WHERE workspace_id =
  '${workspace_id}'`, `infra/terraform/workspace/t0/gateway_requests.sql.tftpl:28`). Other workspaces' spans never reach a kit view.
  `agent_turns` is the only template that reads the trace table.
- **The grants aren't the boundary.** This metastore's owner is `account users` (read live), and a metastore's owner holds its admin
  rights, so every account user, cap-ci included, is a metastore admin there and could grant itself any of these. That's inferred, not
  tried. The guard for another team's rows is the views' join filter, not the grants.
- **No grant is needed there** (read-only, 2026-11-23): `account users` holds `SELECT`, `USE_CATALOG` and `USE_SCHEMA` on
  `uaigw_shared_traces` directly, and the `system` catalog's grants cover `system.ai_gateway`, `system.billing` and `system.lakeflow`.
  So the notebook should show ALREADY for all six access rows there, and grant nothing.
- **The removal list** (for the cleanup after PR-2a-3c) names every grant a proof run makes, from its DONE rows, each revoked and read
  back. If the proof shows only ALREADY, there's nothing of the kit's to revoke on that table, and that is recorded.

### Tests (`ops/tests/test_bootstrap.py`, 107 in all, 36 for 4a-4)
- **Drift against the doc:**
  - the checks the notebook makes, the table's numbers and the block's `echo "N.` lines are the same 1 to 16;
  - each check has one row per line the block prints, a loop's line once per item (counts per check, not each row's label);
  - check 3's two schema lines: the block's own jq, run on the fake's listing, answers what the notebook's rows answer;
  - the notebook's preview, model and system-schema lists equal the block's three `for` loops.
- **Every SDK name exists.** The fake answers whatever it's asked, so a test reads each `client.<service>.<method>(` in the notebook and
  requires a `WorkspaceClient` property and a method of that service's class in SDK 0.168.0. It found `settings_v2`, the account-level
  API, where the notebook needs `workspace_settings_v2`. It checks names, not keyword arguments; the verifier checked those by reading.
- **Each answer that isn't good** (14 cases across checks 2, 3, 4, 6, 8, 9, 10, 11, 12, 15 and 16): the row's result (FIX or INFO), the
  doc's words as its fix, and every other check unchanged.
- **Check 3:** the notebook's own two schemas aren't counted, and every other is, this install's cap-ci's included. The doc's words show
  once per check.
- **The grants:**
  - a good workspace gets none it already has, and ALL_PRIVILEGES counts as every privilege;
  - missing ones are made, read back, then ALREADY, with the metastore-wide note;
  - check 8 asks for SELECT as the block does, while the grant adds USE_SCHEMA;
  - `check` after `prepare` leaves every grant as it was (the fake's grant state compared, and no write);
  - another catalog's trace table: its grants wait, in the same stop as the config's changes, while the others are made; `check`
    shows INFO; `confirm=yes` grants them; then no confirm is asked;
  - a trace grant waiting alone stops before any input is written;
  - a table `account users` already reads needs no grant and no confirm (the scratch workspace's case);
  - a grant you can't make, or whose state you can't read, is a FIX with the command, and the run goes on;
  - system.ai is refused in any case, and a trace table in the `system` catalog stops before anything reads it, even when nothing
    would need granting;
  - a trace table that doesn't exist stops before any grant.
- **A table that isn't the notebook's** (check 17) stops `preflight_table`.
- **Mutation probes**, each caught by a test:
  - first round: no confirm gate; granting what's already held; no system.ai guard; check 12 dropped; `check` writing grants; cap-ci's
    access read as `account users`'; `settings_v2`; `list_project`;
  - after the review: a case-sensitive guard; no `system`-catalog refusal; the config stop leaving out the waiting grants; no stop for
    a grant waiting alone; the confirm stop moved after the writes; granting another catalog's without confirm; check 3's fourth line dropped; check 8 asking USE_SCHEMA too;
    ALL_PRIVILEGES ignored; an unreadable grant stopping the run; check 14's name line dropped; the block's jq or the notebook
    ignoring the schemas' owner (21 in all).

All 107 also run on Python 3.10. The edited block parses in bash and zsh (`-n`), and its two check-3 lines, run for real in both on
the scratch workspace (read-only), printed `[]` and `0`, as the notebook does.

### A read-only run of the checks (2026-11-23, `harness-deployment-v4`, as Austin; not the proof)
`preflight()` alone, from the laptop through the SDK (U2M, the developer profile), on the scratch catalog, with
`trace_table=uaigw_shared_traces.traces.unity_gateway_otel_spans`. Reads only: the same calls the doc's block makes from a terminal.
- **Every check answered, 36 rows,** with no refused call. Results: 1 to 4, 6 to 8 and 10 to 16 OK; 5 INFO (account users may call
  `system.ai` directly, the default); 9 INFO (the FE-managed allow list `fevm-managed-allowlist-DoNotModify`).
- **2:** all six previews on, with their titles ("Unity Gateway Managed Configuration", "Unity AI Gateway", "Unity Gateway Service
  Policies", "Governed agentic app-building", "Production Monitoring for MLflow", "Unity Gateway skills in Genie").
- **3:** the admin's `cap_ops` and `cap_secrets` weren't counted, 0 other `cap_*` schemas, and there's no `default` schema in the catalog.
- **12:** `mcp-services/system.ai.genie_one_mcp` is the name form the API takes.
- **14:** the table was found, cap-ci reads it (through `account users`), and `uaigw_shared_traces` has 0 `cap_*` schemas.
- **No table content was read:** metadata and grants only.

### Proof on the PR head (2026-11-23, `harness-deployment-v4`, as Austin, with his go; PR #177)
This was the release of head `869962e` (anchor `89765bab…`, 708 files), on top of 4a-2's identities and 4a-3's inputs, with
`trace_table=uaigw_shared_traces.traces.unity_gateway_otel_spans` typed and `confirm` left empty in every run. Serverless, Python 3.10.12.
The steps and pass rules were set before the run, with the coach.

**(a) check** (run `1101051069761076`):
- **36 pre-flight rows: 34 OK, 2 INFO** (5: account users may call `system.ai` directly; 9: the FE-managed allow list). Check 14's four
  rows were OK: the name as typed, the table found, cap-ci reads it, and 0 `cap_*` schemas in its catalog.
- **All six access rows ALREADY:** cap-ci on `system.ai_gateway`, `system.billing`, `uaigw_shared_traces`, `uaigw_shared_traces.traces`
  and the table, and the admin on `system.lakeflow`.
- `kit.yaml` was KEPT: 4a-3's copy, written without a trace table, isn't what the notebook renders now. The other three inputs were
  ALREADY. (The KEPT row says "it was edited", which is wrong here: a widget changed. A wording fix for the next change on that line.)

**(b) the named step:** 4a-3's `releases/config/prod/kit.yaml` had no `trace_table` line, and was deleted. The folder kept the other
three inputs and `identities.json`.

**(c) prepare, then (d) check** (run `607775495820924`):
- **(c):** the six access rows ALREADY again, with no DONE and no TODO, so nothing was granted and no confirm was asked. The release
  and its wheel were DONE in `releases/89765bab…/` (the wheel's RECORD SHA-256 starts `bcf5`), `kit.yaml` DONE, the other three inputs
  ALREADY. No stop, and no FIX row in either run.
- **(d):** the trace-table row is OK where 4a-3's was FIX, `kit.yaml` is ALREADY, and pre-flight 14 is OK.
- The stored `kit.yaml` has `  trace_table: "uaigw_shared_traces.traces.unity_gateway_otel_spans"` (line 25).

**(e) the grants read-back after (d):** cap-ci's direct and effective privileges on `uaigw_shared_traces`, its `traces` schema, the table,
`system.ai_gateway` and `system.billing`, and the admin's on `system.lakeflow`, were byte for byte the snapshot taken before (a).
- Direct: none, on all six.
- Effective: what `account users` hold.

**The removal list for the shared table:** empty. The proof made no grant there or on the system schemas, so there's nothing of the
kit's to revoke. The cleanup after PR-2a-3c reads the same six back to confirm it.

**(f) afterwards:** the release copies (`releases/89765bab…/`), the uploaded zip and the imported notebook were removed, and the
listing confirmed it. The volume holds only `config/prod/`: the four inputs (`kit.yaml` now with the trace table) and
`identities.json`, for PR-2a-3a. No table content was read at any step.

**What the record rests on:** the runs' rows are the two runs' saved output. The `kit.yaml` line and the state after (f) were read again
afterwards, read-only, and saved (2026-11-23 07:06Z): the volume lists only `config`, `config/prod/` the five files, and the notebook
folder doesn't exist. (b)'s own output (no `trace_table` line, then the listing without `kit.yaml`) was seen at the time and not saved;
its file can't be read again, since (b) deleted it.

## PR-4a-5: cap-ci manages cap-eval
Quickstart step 1 has the admin make cap-ci a manager of cap-eval. The bootstrap didn't, so it was found while designing PR-2a-3b:
Terraform's `databricks_access_control_rule_set.eval` (`infra/terraform/workspace/main.tf`) takes cap-eval's rule set over, and cap-ci
can only write it as one of cap-eval's managers. So 2a-3b's apply would have failed there.
- **The step** (`eval_manager_rule`, in the identities step after the run-as rule): `roles/servicePrincipal.manager` for
  `servicePrincipals/<cap-ci's application ID>` on cap-eval's rule set. That's the form Terraform writes: dev's Terraform-managed rule
  set holds exactly `servicePrincipals/<cap-ci's application ID>` as manager and user (read-only, 2026-11-23), and the SDK's `GrantRule`
  documents the same form.
- **A deliberate trust:** as cap-eval's manager, cap-ci can grant `servicePrincipal.user` on cap-eval, which is what Terraform's rule set
  does (cap-ci and `eval_job_deployers` as users, so the eval Jobs can run as cap-eval). cap-ci is a workspace admin already.
- **Merged by etag:** the run-as rule's code is now one function (`sp_role`) for both. The rule set is read, merged and written back by
  its etag, so every rule already there stays, and a moved etag is retried, three times. cap-eval's creator (the admin) keeps its
  Manager rule until Terraform's authoritative rule set replaces the whole set at 2a-3b's apply. That rests on dev's run (its set
  holds cap-ci alone as manager now), not on the provider's code, which wasn't read.
- **After that apply the set is Terraform's,** so a refused read or write of it is a FIX row naming Terraform as its owner, and the rest
  of the identities step still runs. (On dev, Austin could read the Terraform-managed set without being its manager, 2026-11-23.)
  The run-as rule still stops on a refusal, as before. Since a refusal before that apply is a FIX too, a proof's pass rule requires this
  row to be DONE or ALREADY.
- `check` says TODO and writes nothing; a second prepare is ALREADY.

### Tests (`ops/tests/test_bootstrap.py`, 113 in all, 6 more)
- prepare makes cap-ci a manager of cap-eval beside its creator, in Terraform's principal form, then ALREADY with no write;
- the merge keeps every rule already there and retries a moved etag;
- check shows TODO and leaves the rule set as it was;
- the identities test now pins cap-eval's rule set too;
- a refused read, or a refused write, of cap-eval's set is a FIX naming Terraform, and the grants and the secret still run;
- the rows read as sentences ("you hold …", "cap-ci holds …").
- **Mutation probes**, each caught: no manager rule; a `users/` principal; the rules replaced instead of merged.

### Proof on the PR head (2026-11-23, `harness-deployment-v4`, as Austin; under his approval of PR proofs there; PR #184)
The release of head `0e23750` (anchor `e303d19e…`, 716 files), two prepares in a row. Raw outputs: `~/.cap-dev/tmp/m17/manager-proof/`.
Pass rules, set with the coach and the verifier: "manages cap-eval" DONE, then ALREADY; cap-eval's whole rule set compared before and
after (every rule and principal; the etag apart); every other identity, access and input row ALREADY except pre-flight 3's two known
FIX rows (core's own schemas, the re-run case 4a-4 left open).
- **Before** (read-only, `snap-0-before.json`): cap-eval's rule set is one rule, manager = the admin.
- **Prepare 1** (run `746315871775820`): SUCCESS. "manages cap-eval" DONE ("granted cap-ci roles/servicePrincipal.manager on cap-eval,
  keeping its 1 rule(s)"); "run as" ALREADY; the release and wheel stored (DONE); the only FIX rows are pre-flight 3's two.
- **After it** (`snap-1-after.json`): one rule, manager = [`servicePrincipals/<cap-ci>`, the admin]. Nothing else in the set changed;
  its etag moved, as a write does.
- **Prepare 2** (run `608386858268802`): SUCCESS, "manages cap-eval" ALREADY ("cap-ci holds roles/servicePrincipal.manager on
  cap-eval"), the same two FIX rows, nothing else changed. **The rule set and its etag are exactly as after prepare 1**
  (`snap-2-after.json`), so it wrote nothing.
- **Afterwards:** the release copies and the notebook removed, checked by listing (`after-tidy.txt`): the volume holds only `config`,
  and `config/prod/` the four inputs and `identities.json`.
- 2a-3b's apply will replace this set with Terraform's (cap-ci as manager and user), and the admin's manager rule goes then.

## PR-4a-6: pre-flight check 3 on a re-run
**The problem.** Since cap-deploy's first core deploy (#181), every prepare on `harness-deployment-v4` has shown two FIX rows for
check 3, listing core's seven `cap_*` schemas, all cap-ci's (most recently in PR-2a-3c's proof,
`~/.cap-dev/tmp/m17/oneshot-proof/out-prepare-A.txt`). Their words say "another install or other data is there", which is wrong for
a re-run of this install, and a resumed install in clean room 4a would open on it. This is #177's known follow-up. Design:
`~/.cap-dev/tmp/m17/pr4a6-design.md`, reviewed by the coach (its own PR; both conditions kept; the kit-folder lookup tested both ways).

**The rule:** check 3's two schema lines also leave out `bundles/core`'s seven schemas (`KIT_SCHEMAS`) when both of these hold:
- **cap-ci owns them**, by the identities record's application ID. On a first run there's no record, so nothing is left out.
- **This environment's install record exists:** `<kit_folder>/.cap-deploy/install.json`, which cap-deploy writes before its first
  stage (PR-2a-3c, #187). The notebook reads it as the admin and checks that it names this environment. `kit_folder` is the stored
  `kit.yaml`'s line, or cap-ci's home, which is what the notebook renders, when there's no stored `kit.yaml` yet.

**Anything else still counts:** another `cap_*` schema, a core-named schema someone else owns, or any schema when there's no record.
A record that's missing, unreadable (its error's class only), not a record, or another environment's means nothing is left out, and
the row says why and which path it tried. When schemas are left out, the rows name them and the record (its path, its release's first
12 characters, its status). The record is read only when cap-ci owns one of core's schemas.

**Check 3 doesn't gate the release.** With A's record there and prepare running B, check 3 is OK. Its note shows A's release, and
the one-shot rule refuses B when cap-deploy runs (PR-2a-3c). Pre-flight reports, and cap-deploy decides.

**Kept in step:**
- `KIT_SCHEMAS` equals `bundles/core/resources/schemas.yml`, and `INSTALL_RECORD` equals cap-deploy's `RECORD` (a test each).
- The doc's row 3 gains the re-run sentence, and says that the block doesn't leave them out, so after an install its check-3 lines list
  the seven. The block is unchanged: it's the CLI path's check before an install. The block's-jq test still holds, since it runs with
  no cap-ci and no record.

### Tests (`ops/tests/test_bootstrap.py`, 128 in all, 15 more)
- **A re-run** with this environment's record and core's seven cap-ci-owned schemas: check 3 OK, and the rows name the seven and the
  record.
- **Without this environment's record** (none, another environment's, unreadable, not base64, not JSON, not a record, an unknown
  status): the seven still count
  (FIX, 7), the row naming the reason and the path, and the SDK error's text never shown.
- **Only core's, only cap-ci's:** a cap-ci-owned `cap_extra` and someone else's `cap_gateway` both count. Core's names owned by
  someone else count, and no record is read.
- **The kit folder:** taken from the stored `kit.yaml`. A record at cap-ci's home isn't used when kit.yaml names another folder; one
  at the named folder is. With no stored kit.yaml, or one without a `kit_folder` line, it's cap-ci's home.
- **A first run** reads no record, even with core's seven schemas already there (no cap-ci yet to own them).
- **A schema listing that fails:** no record is read, and the lines name the error as every pre-flight line does since #177: its
  class and first line (`failed()`). The record's own read shows the class only.
- The existing first-run test now also checks the reason on a cap-ci-owned schema with no record.
- **Mutation probes** (`~/.cap-dev/tmp/m17/rerun-proof/mutants.txt`, run at `8732e6e`; `ops/bootstrap.py` hasn't changed since),
  each caught:
  - core's names left out whoever owns them: 1 test fails;
  - no record needed: 8 fail;
  - another environment's record accepted: 1 fails.

### Proof (harness-deployment-v4, as the admin; under Austin's approval of PR proofs there)
One prepare run of head `770b73e` (anchor `23e42b72…`), run `289234427879474`. The workspace held PR-2a-3c's record (release
`f31e76b0…`, started) and core's seven cap-ci schemas. Raw outputs: `~/.cap-dev/tmp/m17/rerun-proof/`.
- **Check 3: all four rows OK** (`check3-rows.txt`, from the run's output). Both schema lines read "left out as this install's,
  cap-ci's: cap_evals, cap_gateway, cap_images, cap_obs, cap_skills_beta, cap_skills_stable, cap_traces; its record
  /Workspace/Users/<cap-ci>/.cap-deploy/install.json: release f31e76b08eac, started".
- **So the admin can read cap-ci's home** on this workspace (the coach's question; clean room 4a checks it again on a fresh one).
- **Nothing else changed** against PR-2a-3c's prepare (`oneshot-proof/out-prepare-A.txt`), by result counts per row: its two check-3
  FIX rows are now OK, the two store rows DONE, `kit.yaml` KEPT, the rest ALREADY or OK as before. 0 token-like strings.
- The record afterwards is byte-identical to its last saved read, after PR-2a-3c's run 4 (`record-after.json`,
  `oneshot-proof/record-after-4.json`): prepare only reads it.
- **Afterwards:** the release copies and the notebook removed, checked by listing (`after-tidy.txt`): the volume holds only `config`,
  and `config/prod/` the four inputs and `identities.json`.

## PR-4b-1: install makes the cap-deploy Job
The notebook's new mode `install` makes the Job that runs cap-deploy, so the install no longer needs a one-time submit from a laptop.
This part makes the Job and starts nothing: starting it, watching the run and reattaching to one already running are PR-4b-2, with
their own review and proof (the coach split 4b, because the start is the only write that runs cap-deploy). Design:
`~/.cap-dev/tmp/m17/pr4b-design.md` rev 2.

**What install does:**
- **It checks first, as `check` does** (read only): the release, pre-flight, the stored copies, the identities and access, and the
  inputs. Any TODO, FIX or STOP row stops it ("run prepare, and fix what it shows"), naming each. It never makes what prepare makes.
  - **Every FIX row blocks it, whichever row it is** (the verifier asked for this decision). install is the step that deploys, so a
    row that can't be confirmed waits for the admin. Two cases that can come up on an otherwise good install:
    - "manages cap-eval" turns FIX when the admin can't read cap-eval's rule set after Terraform has taken it over;
    - cap-trial's secret turns FIX with 14 days or less left (rotate it first).
  - On the scratch workspace, the last prepare after Terraform took cap-eval's rule set (#188's, run `289234427879474`) had no FIX row.
    Clean room 4a shows whether a fresh workspace differs.
- **The Job `cap-deploy-<env>`** (`deploy_job()`, data, tested):
  - runs as cap-ci (the admin holds `servicePrincipal.user` on it since PR-4a-2);
  - one `python_wheel_task`, `cap_kit_ops` / `run`, with `disable_auto_optimization`;
  - serverless environment 4 (Python 3.12, which cap-deploy's wheel needs), with the stored wheel from `releases/<anchor>/` and
    `databricks-sdk==0.168.0` (`SDK_PIN`, the `%pip` cell's; a test keeps them equal);
  - cap-deploy's parameters: the stored zip, the anchor, the environment, `--mode bootstrap` and `--config releases/config/<env>`;
  - `max_concurrent_runs: 1` with the queue on (gap 79: one deploy at a time);
  - `timeout_seconds: 3600`, queue time included. Each stage's first deploy on the scratch workspace took at most 255 s: core 80 s,
    admin 255 s (the app), Terraform 85 s, telemetry 63 s and evals 66 s. That's from the proofs' saved runs
    (`~/.cap-dev/tmp/m17/job-proof/durations.txt`), and a full re-run took about 60 s. So a fresh install of every stage should take
    about 10 min, an estimate from those runs;
  - tags `cap_kit: bootstrap` and `cap_env: <env>`.
- **Made or reset:** `jobs/list` is read by name, every page. No Job of that name means one is made. One this notebook made (its creator is you, tagged `cap_kit: bootstrap`)
  is reset to this release's spec. Anyone else's, an untagged one, or two of that name stop it, and nothing is written. The Jobs API
  calls are the raw 2.2 ones (`jobs/list` by name, `jobs/create`, `jobs/reset`, `jobs/get`), so the spec stays plain data.
- **Read back:** `jobs/get` must hold every field of the spec (`holds()`: the API's own defaults are allowed, nothing less). The
  Job's direct permissions must be only you as `IS_OWNER` (workspace admins' inherited `CAN_MANAGE` is every Job's); anything else
  stops it, naming it. No app SP and no other principal, until apply mode's approvals.
- **Then one INFO row:** the start comes with the next release of the notebook.

### Tests (`ops/tests/test_bootstrap.py`, 143 in all, 15 more)
- **install after prepare** makes the Job with every field above and starts nothing: no `run-now` or `runs/submit` call.
- **A second install** resets the same Job to the spec, after a field was changed by hand.
- **install before prepare has made everything** stops (the store's TODO is named) and makes no Job.
- **These stop install, and nothing is written:** a Job of that name made by someone else, an untagged one of yours, two of that name
  (matched without case, as the API does, on one page or the second on the next), and a Job that doesn't read back as the spec.
- **A direct permission for anyone else** (a group, a service principal, another user) stops install, naming it. An inherited one
  isn't counted.
- **A refused reset** stops install with the error's class, and nothing more is written.
- `holds()` takes extra defaults and refuses a missing field, a shorter list or another value. The SDK pin is the `%pip` cell's.
- **Mutation probes** (`~/.cap-dev/tmp/m17/job-proof/mutants.txt`), each caught:
  - the adoption check removed: 2 tests fail;
  - the "prepare first" check removed: 1 fails;
  - the read-back removed: 1 fails;
  - the permissions check removed: 1 fails;
  - `jobs/list` read one page only: 1 fails (the second Job on the next page).

### Proof (harness-deployment-v4, as the admin; under Austin's approval of PR proofs there)
Release of head `e346d82` (anchor `8798f1a9…`). Before it, no Job was named `cap-deploy-prod`: `proof.sh job before` printed `jobs/list`
count 0. That was printed, not saved to a file; install 1's "made" row agrees. Raw outputs: `~/.cap-dev/tmp/m17/installjob-proof/`.
- **prepare** (run `79854725662706`): the two store rows DONE, `kit.yaml` KEPT, the rest OK, ALREADY or INFO. No TODO, FIX or STOP,
  so install's readiness check had nothing to stop on.
- **install 1** (run `941654870143248`): "cap-deploy-prod: job 512965621890758, made", the access row OK, the start row INFO. The Job,
  read back (`job-512965621890758-after-1.json`):
  - `run_as` cap-ci's application ID, `max_concurrent_runs` 1, the queue on, `timeout_seconds` 3600, the tags;
  - environment 4 with the stored wheel's path and `databricks-sdk==0.168.0`;
  - one task with `disable_auto_optimization` and cap-deploy's parameters, exactly as `deploy_job()` builds them.
- **The real API confirms what the code assumes** (the verifier's list):
  - the direct permissions are exactly the creator as `IS_OWNER` (`inherited: false`), plus `admins` with `CAN_MANAGE` inherited from
    `/jobs/`. There's no entry for the `run_as` principal;
  - `jobs/list` by name found the Job (count 1, creator the admin, both tags);
  - **0 runs:** nothing was started.
- **A hand edit, then install 2** (run `493048780485884`): I set `max_concurrent_runs` to 5 with a `jobs/update` call (`new_settings`
  holding only that field). `hand-edit.txt` holds its read-back, 5.
  install said "job 512965621890758, reset to this release's spec". Afterwards the settings are identical to install 1's (the two
  read-backs, compared after sorting), `max_concurrent_runs` is 1 again, there's still one Job, and it has 0 runs.
- The ACL, the count and the run count are also saved from a read after install 2 and the tidy (`job-acl-runs.txt`).
- 0 token-like strings in any output or read-back.
- **Afterwards:** the release copies and the notebook removed, checked by listing (`after-tidy.txt`): the volume holds only `config`,
  and `config/prod/` the four inputs and `identities.json`. **The Job stays** for PR-4b-2's proof, which resets and starts it. It goes
  on the scratch workspace's removal list.

## PR-4b-2: install starts cap-deploy and watches it
After 4b-1's Job is ready, `install` runs it. Design: `~/.cap-dev/tmp/m17/pr4b-design.md` rev 2, with the coach's required items.

**What install now does:**
- **Start, or reattach:** `jobs/runs/list` with `active_only` first. A run already going is watched, and no second one is started:
  one running or ending before one queued behind it, then the earliest. The coach required this: a notebook that stopped while
  watching must not lead to two deploys of the same plan. With none going, `jobs/run-now`. "Queued" covers QUEUED, PENDING, BLOCKED
  and every WAITING state (WAITING_FOR_RETRY too).
  - A run that's TERMINATING is watched to its end, not followed by a new one: install reports that run, and the admin runs install
    again for another.
  - `runs/list` then `run-now` isn't atomic. Two installs at once could both start a run; the second queues (one run at a time) and
    plans the same release, so it deploys nothing.
  - Only `runs/list`'s first page is read. With one run at a time and the rest queued, more than a page of active runs isn't
    expected.
- **Watch:** `jobs/runs/get` every 10 s for the first minute, then every 30 s, until the run has ended (TERMINATED, SKIPPED or
  INTERNAL_ERROR), for at most the Job's timeout plus 15 min (`WATCH_MARGIN`), so a run the Job itself times out is seen to end. Past
  that, install stops and says to run it again, which reattaches.
- **cap-deploy's steps:** read from the task run's `jobs/runs/get-output` logs, one row per JSON line that has a `step`. Nothing else
  in the log is shown (pip's lines, for example). Each row's fields are cap-deploy's own (counts and keys, never values), with
  `changes` and `tail` cut to five and the rest counted. `refused` is a STOP row with cap-deploy's reason, and a step with `ok: false`
  is a FIX row. A log the Jobs API cut (`logs_truncated`) gets an INFO row.
  - **What can reach a row besides counts and keys:** the identity and the anchor (`start`), bundle variable names (`values`), the
    Lakebase endpoint's host (`terraform_state`, not a secret), and a failed command's last five lines (`tail`, which cap-deploy has
    already scrubbed of the token and the Lakebase credential), which can name resource values. Rows are capped at 600 characters.
- **The run's release:** cap-deploy's `start` step names the release it deployed. If that isn't the one typed here, it's a FIX row,
  and **install stops**, even when the run succeeded: the run was going before install reset the Job, so this release isn't installed.
  A log with no `start` step (cut, or a crash before cap-deploy's first line) stops it too: which release ran can't be told.
- **The result:** one row with the run's termination code and how long it took. Anything but SUCCESS stops install, after the steps
  and the record row are shown. So does a success for another release (above).
- **The install record row:** read as the admin, by PR-4a-6's `install_of`. A record of another release is a FIX row (the one-shot
  rule refuses it). Otherwise it's OK when the record is `finished`, or is anything after a failed run (it says which). **After a
  successful run, any FIX here stops install:** the record missing or unreadable, another release's, or still `started`. A good
  install ends with this release's record `finished`.

### Tests (`ops/tests/test_bootstrap.py`, 154 in all, 11 more; 4b-1's tests now see the run start)
- **install starts the Job** and shows the rows in order (run, cap-deploy's steps, result, record). The change keys are cut to five
  plus a count, pip's line isn't shown, and the waits are 10 s each in the first minute.
- **A run already going** is watched, and no second run is started.
- **A refused run** shows cap-deploy's reason as a STOP row, then the result, the record row and the stop.
- **A run that outlasts the watch:** install stops after 75 min of fake time, with 30 s waits after the first minute and no second
  run.
- **A reattached run of another release** (TERMINATING) and **a record of another release** are FIX rows, and install stops though
  the run succeeded. A record of another release after a good run of this one stops it too.
- **A successful run that leaves the record `started`** stops install, and so does **a successful run whose log has no `start`
  step**.
- **A run going** is watched before one waiting behind it (WAITING_FOR_RETRY, whose start time is 0).
- **A cut log** gets its INFO row.
- `step_row`, `run_state`'s older fields, and `deploy_steps` dropping non-step JSON.
- **Mutation probes** (`~/.cap-dev/tmp/m17/job-proof/mutants-4b2.txt`), each caught:
  - the reattach removed: 1 test fails;
  - success assumed: 1 fails;
  - every JSON line shown: 1 fails;
  - the record's release not compared, or the run's release not compared: 1 fails each;
  - runs ordered by start time alone: 1 fails;
  - another release's successful run not stopping install: 1 fails;
  - a record FIX after a good run not stopping it: 2 fail;
  - a run whose log has no `start` step accepted: 1 fails.
  - The deadline isn't probed: removing it hangs its test rather than failing it.

### Proof (needs Austin's go for each step, in order)
1. The scratch workspace's cleanup, by the removal lists in `docs/evidence/m17-cap-deploy.md`.
2. `install` on a fresh install there: every stage creates and re-plans to nothing, and the record becomes `finished` (the first live
   `finished` write). Then `install` again: all skip, a new run, the record unchanged.
3. The acceptance run (-27's spec), with Austin's choice on its rows in the append-only eval tables.

The proof confirms on the real API (the verifier's list):
- `runs/list` with `job_id` and `active_only`;
- `run-now`'s `run_id`;
- `runs/get`'s `tasks[].run_id` and `status.termination_details.code` (SUCCESS, RUN_EXECUTION_ERROR);
- `runs/get-output`'s `logs` holding the wheel task's stdout.

It also reattaches once, to a run started before a reset, and checks the release rows.

**What this proof shows, and what it doesn't (the verifier's reading):**
- **Shown:** install's Job reset, its start, its watch, its rows from cap-deploy's output, its stop on a failed run, its record row, and
  its reattach to a run already going (installs 1 to 3).
- **Shown by cap-deploy's bootstrap from a one-time submit, not by install:** a fresh install's creates after admin, #192's live
  config import, and #187's first live `finished` write.
- **Not shown:** install itself running a fresh install, every stage creating, through to the record `finished`. Install 1 stopped at
  Terraform, and installs 2 and 3 found the install already finished. That's still open, for the re-open follow-up and clean room 4a.

**Step 1, the cleanup:** done by #193's remove mode (2026-11-24; `docs/evidence/m17-cap-deploy.md`, "PR-2a-4"). Afterwards the
admin's `USE_CATALOG` was restored, and prepare (run `652231591701241`, on release `ca3c5cb`, anchor `fb0c7e5d…`) showed no FIX, TODO
or STOP. Pre-flight 3 was OK on all four rows (no `cap_*` schemas). Raw outputs: `~/.cap-dev/tmp/m17/fresh-proof/`.

**Step 2, install 1** (notebook run `381755952316804`, Austin's go with the removal's: "afterwards #190's fresh-install proof"):
- "cap-deploy-prod: job 512965621890758, reset to this release's spec", access OK, then "run 748581383197573 of job
  512965621890758 started". So the real API confirmed `run-now`'s `run_id`, `runs/get` until the end, the task's `run_id`, and
  `runs/get-output`'s `logs` holding cap-deploy's stdout: its steps are the rows.
- cap-deploy: the release checked (717 files); the install record written `started` (none before: the first install of this record);
  **core 20 creates**, deployed, re-plan 20 skip; **admin 2 creates**, deployed, re-plan 2 skip, the app ACTIVE and SUCCEEDED from
  the bundle's source.
- **Terraform stopped at `terraform_state_list`:** "No state file was found!", exit 1. The kit's coding-agent config was still
  published, so #192's import listed the state, and on a new pg schema Terraform 1.17.1 answers that way. It was a bug in #192 that
  its fake runner didn't show (it always answered exit 0), **fixed by #195** (`a53cc27`): only the import reads a missing state as
  empty.
- **install then did as designed:** the result row `RUN_EXECUTION_ERROR, after 302 s`, the record row (`started`, this release), and
  a STOP ("didn't deploy this release"). Termination code `RUN_EXECUTION_ERROR` is confirmed on the real API. 0 token-like strings in
  the notebook's rows or cap-deploy's output (`output-748581383197573.json`).
- Left on the workspace: core's 20 objects and the app, from this release, and the record `started` by it.

**The unblock, Austin's go (2026-11-24, "Yes, unblock with the submit"):**
- **The re-open:** the fix is a new release, B = `8347bd5` (#195 merged in, anchor `643e19ef…`). B was refused while A's record
  stood, so the admin deleted it, as #187 documents (`out-reopen.txt`: A's release, `started`, then gone).
- **The gap that showed:** prepare B (run `485803024097456`) then showed pre-flight 3 FIX for core's 7 cap-ci schemas: "no install
  record". `install` refuses on any FIX, so the documented re-open doesn't work through the notebook after a partial install. Remove
  mode can't clear one either: it stops on a missing Terraform state, and validate can make roots for bundles never deployed. That's a
  follow-up, needed before clean room 4a (`docs/plan.md`).
- **The coach's call, with Austin's go:** a one-time cap-deploy bootstrap submit of B as cap-ci (run `787572732610293`), then the
  notebook's install. **The creates after admin come from that submit, not from the notebook.**
  - the record written `started` (B), with no record before;
  - core 20 and admin 2 all `skip` (A's), the app ACTIVE and SUCCEEDED from the bundle's source;
  - **Terraform:**
    - **the published config imported** (`terraform_import`, id `f2c02979-…`): #192's first live import;
    - the plan 99 creates and **1 update, the config's** ("replaces the published coding-agent config with the kit's", Austin's rule);
    - applied the first time; the final plan "No changes";
  - telemetry 8 and evals 24 created, both re-plans all `skip`;
  - **the record `finished`** (`finished_at` 04:28:50Z, release B): #187's first live `finished` write;
  - 0 token-like strings.

**install 2** (notebook run `1082072355488949`):
- "job 512965621890758, reset to this release's spec", then "run 816640630034625 … started", with no FIX, TODO or STOP before it.
- cap-deploy: the record `finished`, not written; core 20, admin 2, Terraform 100, telemetry 8 and evals 24 all unchanged; done ok.
- "SUCCESS, after 91 s", and the record row "release 643e19efe7ed, finished".

**install 3, the reattach** (notebook run `370309316054829`):
- The Job was started by hand first (`run-now` as the admin, run `647229958601796`). install then said "run 647229958601796 is
  already RUNNING: watching it, not starting another", watched it to "SUCCESS, after 21 s", and read the record as finished.
- The Job's runs afterwards are exactly three (`748581383197573` RUN_EXECUTION_ERROR, `816640630034625` and `647229958601796`
  SUCCESS), so no second run was started.

**Confirmed on the real Jobs API:** `run-now`'s `run_id`; `runs/list` with `active_only` (the reattach); `runs/get` until TERMINATED;
the task's `run_id`; `termination_details.code` SUCCESS and RUN_EXECUTION_ERROR; `runs/get-output`'s `logs` holding cap-deploy's
stdout. 0 token-like strings in every notebook row and cap-deploy output (`~/.cap-dev/tmp/m17/fresh-proof/`).

**Afterwards:** both releases' copies and the notebook removed, checked by listing (`after-tidy.txt`); the volume holds only `config`.

**Step 3, the acceptance run** (Austin's go, "Yes, run it"; -27's spec), on the fresh install:
- The deployed `cap-harbor-regression` (job `407829930399868`; `job-settings.txt`: `run_as` is cap-eval's application ID, the
  schedule PAUSED) was run with `suite`
  `suites/smoke.yaml`, `agent` oracle, `attempts` 1 and `variant` `acceptance:pr-4b-oracle`. Run `484559695082568` SUCCEEDED in 303 s,
  with every task SUCCESS: deploy_check, harbor, integrity, quality, review, gate and mlflow_run. No model tokens were used.
- **Its rows** (`~/.cap-dev/tmp/m17/acceptance-proof/rows.txt`, read as the admin; the only rows in each table there; that file's
  first `harbor_integrity` query named a column the table doesn't have, and the second one, quoted here, is right):
  - `harbor_trials`: one row, `cap/fix-median`, reward 1.0, `reward_valid` true, `failure_cause` null, variant
    `acceptance:pr-4b-oracle`, `kit_commit` `8347bd5` (release B), harness `oracle`, `labels.harbor_version` 0.26.0, no tokens;
  - `harbor_integrity`: one row for that trial, verdict `no_trajectory`, no hack or suspicious rules, `rules_version` `5602c878004d`;
  - `harbor_gate_results`: verdict `no_baseline`, reason "no baseline: no earlier run in its slot to compare with",
    `labels['card.verdict']` `incomplete`;
  - `harbor_quality`: no row (the oracle trial has no from-pr export).
- **The MLflow run** `0a08cf1f…` (`mlflow-run.txt`) is in `/Users/<cap-ci>/cap-evals`: FINISHED, `harbor.run` `job-484559695082568`,
  `gate.verdict` `no_baseline`.
- **Pass:** reward 1, the one real check, holds. `no_trajectory` and `no_baseline` are what an oracle run on a fresh install produces
  by construction (no agent trajectory, no earlier run in its slot), so they show the integrity and gate tasks ran and wrote their
  rows, not that anything passed. The MLflow run shows the run was logged. 0 token-like strings.
- These rows stay in the scratch workspace's append-only tables until the next cleanup drops them (Austin's choice).

## PR-4b-3: reopen, to resume a partial install with a fixed release
#190's proof found that the documented re-open, a workspace admin deleting the install record, doesn't work through the notebook after
a partial install: pre-flight check 3 then counts core's 7 cap-ci schemas as another install's, and `install` stops on that FIX.
Design: `~/.cap-dev/tmp/m17/reopen-design.md` rev 2, with the coach's changes to rev 1. The coach and the verifier then reviewed the
code. This section is the code after their changes.

**What reopen does** (notebook mode `reopen`, run as the workspace admin, with the new release's anchor typed):
- **It checks first,** as `check` does. Any TODO, FIX or STOP row stops it, as for install: a release that isn't stored couldn't be
  installed anyway. Check mode never reads **confirm**, so reopen's word adds no rows.
- **It re-points only a started install of this environment.** Each refusal is a STOP before anything is written:
  - **no record:** run install, which starts one;
  - **a record `install_of` can't use** (another environment's, unreadable, not JSON, an unknown status), or one cap-deploy wouldn't
    read (other fields, a malformed history): reopen won't write over it, so open it;
  - **a finished install:** a new release goes through apply mode (PR-2b, not built), or remove mode first (which deletes the eval
    history), then a new install;
  - **a record naming this release already:** run install.
- **No run of `cap-deploy-<env>` may be going.** A run reads the record when it starts and again when it finishes. A Jobs API error
  here shows its class only.
- **A preview, then a word.**
  - Without the word, one TODO row shows the record's release, commit and start time, the release it would name, and the history
    entry it would add with the admin's name.
  - The word is `reopen <the record's release, first 12> to <this release, first 12>`, typed in **confirm**. This differs from design
    rev 2's `confirm=yes`: widgets keep their values between runs. A `yes` left from `prepare`, or a word left from another release's
    preview (the coach's case: preview B, then type C's anchor), is never this one.
- **The write.**
  - The record it would write is checked against cap-deploy's rule first: a user with no name (the SDK's `user_name` is optional)
    would make the history entry unreadable to cap-deploy, so nothing is written.
  - The record is read again just before the write, and any change since the first read stops it.
  - It's then written through the Workspace API as the admin (RAW, overwrite), in cap-deploy's own layout:
    - `release` and `commit` become the new release's;
    - `status`, `started_at` and `finished_at` are kept;
    - `reopened_from` gains `{release, commit, at, by}` for what the record named.
  - A second reopen appends, so the first entry stays.
  - It must read back equal, as a parsed record. A refused write shows the error's class only.
- **Then `install`:** cap-deploy sees its own release in a started record and goes on. The record exists the whole time, so check 3's
  #188 exemption holds throughout.
- **Until install resets it,** the Job `cap-deploy-<env>` still holds the earlier release's spec. Any run of it is refused by the
  record before any stage, so that Job is harmless.

**cap-deploy:**
- A record may carry `reopened_from` (`REOPENED`): a non-empty list whose entries have exactly `release, commit, at, by`, all
  strings. Any other extra field is still refused.
- Finishing keeps the list, and the `install_record` step shows how many re-points it holds.
- The refusal of another release says what to do, by status:
  - a started install is re-pointed with reopen;
  - a finished one is removed first (`--mode remove --discard-history`, which deletes its eval history), then bootstrapped again.
- The old advice, deleting the record, is gone. Check 3 then counts the install's schemas, and create-only refuses whatever the new
  release changes, the evals Jobs' `--kit-commit` at least.

**Threat model, in one line:** an admin can re-point a started record to any checked release, and the record names who did it and
when. That's no more than the delete an admin could always do. cap-deploy's create-only rule still applies, so the new release's
resources face a first install's plan, and cap-ci never re-points a record.

**What reopen can and can't resume (the verifier, the coach):**
- **It can:** an install that stopped at a stage boundary, where the new release leaves everything already made unchanged. What it
  made plans as skip, and what's missing is created.
- **It can't:**
  - a change the new release makes to anything already made: that plans as an update, which create-only refuses;
  - a resource a failed apply left tainted, which plans as a replace;
  - any other release once evals' Jobs exist: their `--kit-commit` always changes (`bundles/evals/resources/jobs.yml`), so evals'
    plan is refused.

  cap-deploy's remove mode clears an install that reached evals. One refused before then can't be cleared yet (the verifier):
  remove mode stops on a Terraform state that was never written, and on the roots `bundle validate` makes for bundles never
  deployed. Those partial-install gaps are deferred to their own PR. The preview says this.
- **Other limits:**
  - Only the Job's runs are checked as going. A one-time submit of cap-deploy needs an admin, outside the notebook's path, and
    isn't seen.
  - The re-read before the write narrows the race with another writer but doesn't close it, since the Workspace API has no etag.
    cap-deploy's `finish_record` re-reads too, and refuses to finish a record that no longer names its release. Create-only bounds
    what a lost update could do.

**Deferred, to its own later PR (the coach):**
- remove mode's partial-install gaps, with no `--terraform-never-applied` flag;
- `prepare`'s own `confirm=yes`, and step 1's cross-catalog confirm, which have the same stale-widget weakness.

### Tests
- **`ops/tests/test_bootstrap.py`:**
  - the preview, which writes nothing for: no word, a `yes`, the old release's word alone, a word naming another new release, and a
    short one;
  - the re-point: record equality, cap-deploy's layout, check 3 OK afterwards, and a second reopen refused as "already names this
    release";
  - a second reopen appends;
  - twelve refusals, each with its advice. Only the missing record says to run install:
    - finished, this release, no record, another environment, unreadable;
    - an extra field, an empty history;
    - a run going, the Jobs API refused, not prepared;
    - a refused write, a garbled write;
  - a record that changes before the write;
  - a user with no name: nothing written;
  - **a table of thirteen records run through both the notebook's `cap_deploys_record` and cap-deploy's `read_record`.** They must
    agree on each: good ones, with one or two entries, then an extra field, an empty history, a history that isn't a list, an entry
    missing a field, an entry with an extra one, an entry with a value that isn't a string, an entry that isn't a dict, and an unknown
    status. The one difference is on purpose: a commit that isn't text, which cap-deploy reads and the notebook refuses, since it
    shows the commit's first 12 characters;
  - cap-deploy's own `read_record` and `install_record` on what reopen wrote: its release goes on, and the old one is refused;
  - the record's constants equal cap-deploy's.
- **`ops/tests/test_deploy.py`:**
  - a re-pointed record goes on, and finishing keeps its history;
  - a re-pointed record still refuses another release;
  - five malformed histories refused;
  - the refusal's advice per status, never a delete.
- **Run:**
  - The PR's hosted CI on `5bede4b` passed: ops-tests (the full suite, Python 3.12), the bootstrap job on Python 3.10, and the release
    check.
  - Locally, the mutants' test selections pass on the unmutated final code: 85 tests.
- **Mutation probes** (`~/.cap-dev/tmp/m17/r4b3/mutants.py`, run by `run-mutants.sh`, each file restored with `git checkout`): **29 of
  29 killed** on the final code, each by at least one failing test (`mutants-run-29.txt`).
  - **The design's two:** a finished record re-pointed, and the history append dropped.
  - **The preview and the word:**
    - no preview;
    - the word unbound to the new release (the coach's stale-widget case).
  - **The gates, each dropped:**
    - the re-read before the write;
    - the read-back;
    - a run going;
    - not prepared;
    - the same release;
    - a record cap-deploy wouldn't read;
    - the record to write;
    - "run install" for every reason;
    - the Jobs API error's class.
  - **What's written:**
    - who;
    - the entry naming the new release;
    - the commit left old;
    - status not kept;
    - `started_at` not kept;
    - an empty history accepted;
    - an entry's fields unchecked;
    - the record check without the status (the verifier's re-check).
  - **The refactor install shares:** install's `not_ready` dropped, and `jobs_named` reading one page.
  - **cap-deploy:**
    - `reopened_from` refused;
    - its check dropped;
    - an empty history accepted;
    - the `reopened` count dropped;
    - the advice by status;
    - `finish_record` dropping the history.

### Proof (harness-deployment-v4, 2026-11-24, as the admin; Austin's go "All steps")
Scratch files: `~/.cap-dev/tmp/m17/reopen-proof/` (`proof.sh`, every run's output, each record read with its SHA-256).
- **What ran:** release B is `5bede4b`. The verifier's re-check then changed `ca9f3db` and `19ae1e7`: reopen's preview text, two
  messages, and the status in the record check. The tests and the 29 mutants cover those changes; the workspace didn't re-run them.
- **The releases:** A = `a7011df` (main, anchor `6a0f8441…`) and B = `5bede4b` (this PR, anchor `1e9c532a…`). Both were built with
  `build_wheel.py --write-release --commit` and verified (717 files each). `git diff a7011df 5bede4b` touches only `ops/` and
  `docs/`, so nothing in `bundles/`, `infra/` or `config/` differs.
- **Before:** the record of release `8347bd5`'s install, `finished` (#190's), and the Job `cap-deploy-prod` (`512965621890758`) on
  that release's spec. The volume held only `config`.
- **Prepare A** (A's notebook, run `598347935425707`): no TODO, FIX or STOP. A's zip and cap-deploy's wheel were stored, identities
  and inputs ALREADY, `kit.yaml` KEPT.
- **Step 1, remove.**
  - The dry run as cap-ci (`589630938857096`) wrote nothing. It listed evals 24, telemetry 8, Terraform 89 (11 kept), admin 2 and
    core 19 (`cap_tfstate_project` unbound, last), the project purge and the record.
  - Austin read it. The removal (`35611683649497`) then succeeded:
    - each bundle was destroyed and its root checked gone;
    - Terraform `state rm`'d the 11 kept addresses, its destroy plan was "0 to add, 0 to change, 89 to destroy", and the state was
      empty after;
    - `projects/cap-tfstate` was purged, and the record deleted ("doesn't exist" afterwards).

    This dropped the acceptance run's rows, as Austin chose. 0 token-like strings.
- **Step 2, A's partial install** (off the notebook's path, as the coach asked).
  - **The Job reset:** reset as the admin to A's spec, built by A's own `deploy_job()`, so the settings are the ones A's install
    would make.
  - **The override check:** a run-now with `python_params: ["--help"]` (`28090984824749`). The run's `overriding_parameters` held it,
    and its log was cap-deploy's own usage text. It ended RUN_EXECUTION_ERROR, since argparse exits and the wheel runner counts any
    `SystemExit` as a failure, and it touched nothing. So run-now's `python_params` reaches a wheel task.
  - **The prefix run:** run-now with A's parameters plus `--stages core,admin` (`905243070286120`), SUCCESS:
    - the record was written `started`, release A;
    - core: 20 creates, deployed, re-plan 20 skip;
    - admin: 2 creates, re-plan 2 skip, the app ACTIVE and SUCCEEDED from the bundle's source;
    - no Terraform.
- **Prepare B** (B's notebook, `852537411939942`): B was stored. Check 3 was OK, with core's 7 cap-ci schemas left out "as this
  install's", because A's record stood. No TODO, FIX or STOP.
- **Step 3, reopen B.**
  - **With `confirm=yes`, as prepare leaves it** (`241962404271588`; passed as a notebook parameter, `nbrun-241962404271588.json`):
    one TODO row, the preview, naming A and B and asking for
    `reopen 6a0f8441da23 to 1e9c532a9025`. No other row was a TODO, FIX or STOP. The record's SHA-256 was unchanged (`db3c9605…`
    before and after).
  - **With the word** (`299511196578196`): DONE. The record read back:
    - `release` and `commit` B's, `status` `started`;
    - `started_at` A's (07:45:52Z), `finished_at` null;
    - `reopened_from` `[{release: A, commit: a7011df…, at: 07:52:58Z, by: <the admin>}]`.

    The admin's write into cap-ci's home folder worked.
- **Step 4, install B** (B's notebook, `660559444323598`). No row was a TODO, FIX or STOP:
  - the Job was reset to B's spec and run `811048824728135` started, SUCCESS after 121 s;
  - cap-deploy's `install_record` step showed `started`, not written, **`reopened: 1`**;
  - **core 20 and admin 2 all `skip`:** A's objects, unchanged by B;
  - Terraform imported the published config (`f2c02979-…`), planned 99 creates and 1 update (the config, #192's one exception),
    applied, and its final plan was "No changes";
  - telemetry 8 and evals 24 were created, both re-plans all skip;
  - **the record `finished`, written by cap-ci,** keeping `reopened_from`: cap-ci overwrote a file the admin last wrote;
  - install's record row read "release 1e9c532a9025, finished";
  - 0 token-like strings, in the notebook's full output (`nbout-660559444323598.json`) and cap-deploy's log
    (`out-deploy-811048824728135.txt`).
- **Step 5, reopen against the finished record**, read only (`876005984303520`): confirm held the A-to-B word
  (`nbrun-876005984303520.json`), and the run still stopped: "the install by release 1e9c532a9025 (commit 5bede4b4052e) is
  finished. reopen re-points only a started install…". The record's SHA-256 was unchanged (`9b06e83a…`). The three reopen runs'
  full outputs (`nbout-*.json`) hold 0 token-like strings.
- **The Job's runs afterwards** (`job-runs-after.json`): six, which are #190's three plus exactly this proof's three: `--help`, A's
  prefix and B's install. reopen started none.
- **#190's open item, partly closed:** here the notebook's install created Terraform's, telemetry's and evals' objects itself and
  finished the install. Core's and admin's first creates came from the off-path run-now, though, so "install runs a fresh install to
  finished" stays open for clean room 4a (the coach).
- **Afterwards:**
  - both releases' copies and the proof's notebook were removed, and the volume holds only `config`;
  - the scratch workspace now runs release B's install, `finished`, with its record's history;
  - the Job's spec names B's stored wheel, now removed, so a run of it would fail until a `prepare` stores B again. That's the same
    state #190's tidy left.

## PR-4a-7: prepare's confirm is a word naming what it accepts
Clean room 4a's to-do list, raised by the coach and the plan keeper during #197. Widgets keep their values between runs, so a `yes`
left from an earlier run accepted whatever the next prepare listed. Design: `~/.cap-dev/tmp/m17/confirm-word-design.md` rev 1, with
the coach's changes ("build with changes"). Austin, 2026-11-24: "good to go".

**What a stale `yes` accepted before:**
- **grants on another catalog's trace table** (step 1's cross-catalog confirm). Change the trace_table widget, and prepare granted
  cap-ci USE_CATALOG, USE_SCHEMA and SELECT on it at once, with no new stop. The kit's views then copy that table's prompts and replies
  into kit views others read;
- **another release's config changes**, before the coding-agent config is first stored;
- **an outside table cap-ci could already read** (the coach's case). `lacks` counts groups and parents, so no grant waited, no confirm
  was asked, and kit.yaml named the table silently. #177's proof on v4 was this case: the shared table, all six access rows ALREADY.

**What changed:**
- **The word** (`confirm_word`) is `accept <anchor12> for <env>`, plus ` and <trace_table>` when the typed table's catalog isn't the
  kit's.
  - It's built from widgets only, not from grant state. So a word read in `check` still holds in `prepare`, even if someone grants or
    revokes in between, and a run that made the grants and then stopped on something else keeps its word.
  - The release decides which models the render drops or remaps (`render_inputs` takes them from its `config/dev/`). The environment
    is there to make the word readable. The table is named because the risk is the kit's views copying it, not the grant itself.
  - It's readable, not a digest, so the admin sees what they accept. The comparison is exact, as reopen's is.
- **What waits for it:**
  - step 1's grants on an outside table. Their DONE rows end "(accepted by `<word>`)", so a re-grant shows;
  - the config's changes, until the coding-agent config is stored (the OK row: "confirmed by `<word>`");
  - **the first kit.yaml naming an outside table**, even when cap-ci already reads it (row `trace table outside`).
- **A `yes`, or another run's word, accepts nothing.** A TODO row `confirm` says so ("a yes counts for nothing, since it may be left
  from an earlier run"). The one stop names the word in backticks, and so do check's INFO rows.
- Install doesn't write, so confirm is still ignored there. Reopen keeps its own word.
- **The KEPT row** now says "it was edited, or a widget changed since it was written". That's #177's carried nit, since this is the
  next change to `env_inputs`, and it's the row limit 2's case shows.
- The notebook's header cell and the confirm widget's help text say so. The quickstart, the prerequisites and kit-admin don't mention
  the notebook's confirm (grepped).

**Limits:**
- **Revoke, then re-grant:** if the table's owners revoke cap-ci's access, a later prepare of the same release with the word still in
  the widget grants it again. The DONE row says the word accepted it.
- **The widget against a stored kit.yaml** (predates this PR): `step1_access` takes the table from the widget, even when the stored
  kit.yaml is KEPT naming another one. So grants can go to a table kit.yaml never uses. The word now makes that visible, not silent.
- **The word doesn't name the catalog** (the verifier). The listed changes carry the catalog's name, since the render swaps it in
  before it lists them. So a word read for catalog A also accepts catalog B's list for the same release, environment and outside
  table. The models dropped or remapped are the same, and another catalog is another inbox, with its own identities and inputs.
- **Case:** the four places that decide "outside" (the word, the kit.yaml gate, `outside()` and pre-flight check 14) compare the
  table's catalog with the kit's case-sensitively. A kit-catalog table typed in another case counts as outside and asks for the longer
  word. That's the safe side. A fix would change all four together.
- **Check shows two INFO rows** for an outside table whose grants are missing (`trace access` and `trace table outside`). In check,
  step1_access returns nothing waiting, so the gate can't see the grant row. In prepare there's one item in the stop.

### Tests (`ops/tests/test_bootstrap.py`)
- The `prepared` helper's default confirm is the run's own word, no longer `yes`.
- **The word:** it names the release and the environment, and a trace table only when it's outside the kit's catalog.
- **Stale confirms accept nothing**, with an outside table and the config both waiting:
  - `yes`;
  - another release's word, another environment's, another table's, and the word without its table.

  Each leaves no grant, no input written, a TODO `confirm` row and a stop naming the word.
- **The word accepts:**
  - check's INFO rows name it;
  - prepare grants and writes, and its rows say "confirmed by" and "accepted by".
- **An outside table cap-ci already reads:** kit.yaml waits for the word, with `yes` refused, check's INFO row naming it, and nothing
  granted; then the word writes kit.yaml; then a stored kit.yaml asks nothing.
- **A table in the kit's catalog** needs no word for itself.
- The full ops suite passes locally: 404 tests.
- **Mutation probes** (`~/.cap-dev/tmp/m17/r4a7/mutants.py`, `mutants-run.txt`): **12 of 12 killed**. Each was restored with
  `git checkout`. The mutants:
  - a `yes` accepted by the grants, by their return, by the config and by the kit.yaml gate;
  - the word without its trace part, without the release, or without the environment;
  - the trace part on every typed table;
  - the outside kit.yaml gate dropped, which is what keying the part on a waiting grant would lose;
  - the stop, or check's grant row, naming no word;
  - the DONE row saying nothing.

### Proof
**No workspace proof** (the coach's option 1, and my lean under Austin's go):
- **v4 asks for nothing:** its inputs are stored and the shared table's grants are ALREADY.
- **A scratch table is a write:** a scratch catalog and table on v4 would be writes to the shared FE metastore, and real grants there
  would gain little.
- **No new API call:** the change adds none (`lacks`, the grants and the volume writes are as before), so #160's Sandbox lesson
  doesn't apply.
- **Clean room 4a runs it:** it sets a stale `yes` on purpose before its first prepare. That should give the TODO row and a stop naming
  the word. If 4a's trace table is in the kit's catalog, the outside-table paths stay covered by the fakes only (the plan keeper).

## PR-4b-4: the notebook's remove mode
Since PR-2a-7 (#207), cap-deploy's write modes run only as a run of `cap-deploy-<env>`. So a removal needed a terminal `run-now` with
Job parameters. This mode is that removal from the notebook, the remove mode the M17 plan's PR-4 names. Design:
`~/.cap-dev/tmp/m17/nb-remove-design.md` rev 1, with the coach's changes ("build with changes").

**What it does (`remove`):**
- **Its gate is narrower than install's** (the verifier and the plan keeper): this release checked and both copies stored, and the
  kit's identities. A TODO or FIX elsewhere, such as a secret near its expiry, a pre-flight row or a trace table not typed, doesn't block a
  teardown: a `remove gate` row lists it. Then it stops, before any run, on:
  - no install record ("nothing to remove"), unless the Job's latest run removed this release (below);
  - a record of another release (cap-deploy removes only the release its record names, #198);
  - not exactly one Job made by this notebook;
  - a Job whose spec runs another release (run install with this release first, which resets it);
  - any other run of the Job going or queued.
- **Without its word, a run is a dry run.** It starts `{"mode": "remove", "dry_run": "true", "discard_history": "true"}`, watches it,
  shows cap-deploy's steps (what each stage would delete, the project, the record), and gives the word **`remove <env> <anchor12>
  after dry run <run id>`**. This is also the dry-run-only path: each run without the word makes a new dry run, which retires the last
  word.
- **With the word, the dry run it names must still stand:**
  - it is the Job's latest run (`runs/list`, newest first);
  - it ended TERMINATED SUCCESS;
  - its parameters are exactly a removal's dry run;
  - it ended within 24 h (`DRY_RUN_HOURS`), since what's in core's schemas can change by hand;
  - its start step names this release.

  If any fails, the reason shows (a TODO `confirm` row) and a new dry run runs instead. A `yes` counts for nothing.
- **The removal** starts `{"mode": "remove", "dry_run": "false", "discard_history": "true"}` and is watched to the end. Then the
  record is read back as gone: a failed removal, or one that leaves the record, is a stop. Last comes a row naming what a removal leaves
  and who removes it:
  - the SPs and their secrets, and `cap_secrets`;
  - `cap_ops` and the Job;
  - cap-ci in `admins` and its catalog grants;
  - cap-eval's rule set;
  - cap-ci's `system.*` and trace grants;
  - the admin's `system.lakeflow` grant and `servicePrincipal.user` role on cap-ci;
  - the add-only `USE_CATALOG`;
  - the published coding-agent config (no DELETE).
- **Reattach:** if a removal (`dry_run=false`) is already going, remove watches it, then reads the record back. That's how install
  reattaches (#190).
- **A removal that ended while the notebook wasn't watching is shown** (found in this PR's proof, below). With no record, if the Job's
  latest run was a removal of this release (its parameters exactly `REMOVE_GO`, its start step naming this release), remove shows that
  run's steps rather than "nothing to remove". If it succeeded, the record reads back as gone and what stays is listed. On v4 the
  removal ended in 91 s, before the next notebook run had started, so reattaching alone never showed the admin the result.
- **A removal that failed after it deleted the record never asks for a dry run** (the verifier). cap-deploy deletes the record last,
  after every stage and the state project, so such a run (its read-back failing, say) left nothing for remove to run, and a dry run
  can't start without a record. Whether the notebook watched it or finds it later, the stop says so and points at the run. The claim
  rests on cap-deploy's own `install_record` step (`removed: true`). Without it, say when the record was deleted by hand or the run's
  check of the delete was refused, the stop says the record is gone without saying this run deleted it, and still asks for no dry run.
  A failure in a stage, with the record left, still asks for a dry run first.
- **The result row gives the run's own time** (`in N s`, from its start and end), not the watch's, which is 0 s for a run that had
  already ended.
- **From the coach:**
  - **`start_and_watch` is split** into `start_run` (run-now with explicit `job_parameters`) and `watch_run`, rather than taking a
    flag that switches off its stop on a removal. install now starts its run with `BOOTSTRAP_RUN` explicitly.
  - **cap-deploy's `queued_after` step shows as a FIX row:** a run queued during a removal will install afresh.
  - **#207's verifier nit:** an unset `max_concurrent_runs` now reads "doesn't say how many runs it allows at once".

**Limits:**
- **The word guards the notebook only** (the verifier). A terminal `run-now` with `{"mode": "remove", "dry_run": "false",
  "discard_history": "true"}` removes with no dry run: cap-deploy doesn't require one, and this PR's proof step 1 is exactly that.
- **A window between the check and the start** (the verifier). A run started between `dry_run_ok` and the removal's run-now isn't seen by
  the word check. If it runs first in the queue, the removal then starts with nothing else active, and the listing the admin read is
  stale. It's narrow, since only an admin can start a run of the Job.
- **The dry run lists keys and counts, not the tables in each schema core deletes.** Counting them (so "with every table in them" is
  visible) is a follow-up for cap-deploy.
- **Only the Job's latest run is checked for an ended removal** (the plan keeper). After any later run (a manual `run-now`, or a
  bootstrap refused before it writes the record), or once the run ages out of the Job's run history, remove says "nothing to remove".
  Each later remove shows the same ended removal as DONE again, and starts nothing.
- **A removal still running after it deleted the record** is shown only if the Jobs API gives a running task's log (its start step).
  That's untested on a workspace. If it doesn't, remove says "nothing to remove", which is safe (the verifier).
- **Removing the bootstrap's own objects** is the playbook's manual steps (PR-6). That narrows the M17 plan's PR-4 bullet, which had
  remove delete the SPs and cap-ci's home as well.

### Tests (`ops/tests/test_bootstrap.py`)
- **The fake:**
  - run-now records each run's `job_parameters`;
  - `runs/get` returns them and an end time;
  - `runs/list` without `active_only` gives the latest run;
  - a removal's run deletes the record, unless a test says it leaves it;
  - the clock can act while the notebook waits.
- **New cases:**
  - install starts as a bootstrap, explicitly;
  - the dry run comes first, and its word names it;
  - the word removes, the record goes, and what stays is shown;
  - a `yes`, an older dry run's word, another environment's word and another release's word remove nothing;
  - a dry run older than a day stands for nothing;
  - a failed dry run gives no word, and a word typed for it removes nothing;
  - a word naming the install's own run (a bootstrap) removes nothing;
  - a failed removal stops;
  - a removal that leaves the record stops;
  - reattaching to a removal going;
  - four gates stop before any run;
  - `queued_after` is a FIX row.
- **After the reviews:** a FIX a removal doesn't need (a trace table not typed) lists, doesn't block; and a release not stored stops.
- **After the proof's gap:**
  - a removal that ended while the notebook was away is shown: its steps, the run's own time, the record gone, what stays, and no new
    run;
  - with no record, "nothing to remove" when the latest run is a dry run, another release's removal, a bootstrap, or a removal with no
    start step, and when there are two Jobs;
  - an unreadable record isn't taken for an ended removal.
- **After the verifier's read of the fix:**
  - a removal that failed after deleting the record never asks for a dry run, watched or found later, with no DONE and no "what stays";
  - one that failed with its record left still asks for a dry run first. The fake now deletes the record only for a removal that
    succeeds, unless a test says it failed after.
- **After the verifier's second read:** a failed removal whose record was then deleted by hand is found, but isn't said to have deleted
  it.
- The full ops suite passes locally: 500.
- **Mutation probes** (`~/.cap-dev/tmp/m17/r4b4/mutants.py`, `mutants-run.txt` and `mutants-run-2.txt`): **16 of 16 killed**. Four
  survived the first run (the dry run's success and parameters unchecked, the record not read back, a failed removal passed): one
  because the `-k` selection missed its test, and three for want of a test. The tests above were added, and all four were killed on
  the whole file. After the reviews, 2 of 2 more were killed on the narrower gate (`mutants-run-3.txt`). After the proof's gap, 3 of 3
  on the ended removal (`mutants-run-4.txt`: never shown; any release's shown; a dry run shown as a removal). The verifier then found
  four that survived (an ended removal shown DONE unchecked, the no-record guard dropped, two Jobs taking the first, a missing start
  step counting). After the tests above, `mutants-run-5.txt` killed 9 of 9: those four, the record-gone stop disabled, the run's own
  time dropped, and the earlier three again on the shared reads. After the second read, `mutants-run-6.txt` killed 2 of 2 (the
  `install_record` step not checked, either way). **29 of 29 distinct mutants in all.**

### Proof (harness-deployment-v4, 2026-11-24/25, as the admin and cap-ci; Austin's go "All four steps"; PR #209)
Scratch files: `~/.cap-dev/tmp/m17/nbremove-proof/` (`proof.sh`, `reattach.sh`, every run's output, the listings).
- **The releases:**
  - E = `d1e1d1d` (anchor `02a76763…`), whose install v4 held;
  - F = `ecc02c9` (#209's head when the proof began, anchor `f74c827f…`).
- **1. E's install removed through the Job, by `run-now`** with Job parameters: the dry run (`847289140428635`, 45 s), then the
  removal (`156580077165450`, 136 s). Each passed #207's check (`job_run`: RUNNING, `mode=remove`, `dry_run` as given). Terraform
  destroyed 96, the project was purged, the record deleted, and all four roots are absent. That's the first real removal through the Job,
  which #207 deferred.
- **2. F prepared** (`81237701651555`, F stored), then **the notebook's install of F** (`852815472873806`, Job run `365459671686098`,
  296 s). The run started as an explicit bootstrap and its check passed. The record was F's, `finished`.
- **3. The notebook's `remove` with F:**
  1. **No word** (`320913915816918`): a dry run (`219556910765597`) through the Job, its would-delete list shown, then the word
     `remove prod f74c827f1fc9 after dry run 219556910765597`.
  2. **A stale `yes`** (`157611252727787`): a TODO `confirm` row ("isn't the word for this install's latest dry run"), and a new dry run
     (`949345025151943`).
  3. **The first, older word** (`777346921799272`): refused, "run 949345025151943 has run since", and a new dry run (`1039312154296044`).
  4. **The word for that dry run** (`92322865798352`):
     - the removal started (`400718920077647`, 91 s, SUCCESS: Terraform's 96 destroyed, the project purged, the record removed);
     - `reattach.sh` cancelled the notebook's run while the removal was RUNNING.
  5. **remove again** (`841803427172663`) found no record and stopped with "nothing to remove": the removal had already ended. **That's
     the gap fixed above:** the run now shows the ended removal, proved with release H (below), which replaces step 4 (F's install
     again).
- **What the removal left** (`left-after-f-remove.txt`, `grants-after-f-remove.json`, `roots-after-f-remove.txt`), each item on the
  "what stays" row:
  - the four kit SPs and the scratch SP;
  - `cap_ops` and `cap_secrets`;
  - the Job;
  - cap-ci's four catalog grants;
  - the scratch SP's add-only `USE_CATALOG`;
  - the admin's own three privileges;
  - the published config.

  Every bundle root was gone.
- **Token scans:** 0 token-like strings in every cap-deploy log.
- **Release G** = `424855b` (the fix, anchor `2570d64f…`) was prepared (`669877919326189`: G stored, the same rows as F's, no stop).
  The verifier's fixes then changed the code, so G was superseded before its install. It stays stored in `releases/`.
- **With release H** = `392f23d` (the verifier's fixes; anchor `1fe9169c…`): steps 2 and 3 again under the same go, on the same
  scratch workspace, 2026-11-25. v4 had had no install since step 3's removal.
  1. **Prepared** (`162259492840283`): the same rows as G's, no stop.
  2. **Installed by the notebook** (`311718966376003`, Job run `921237334565511`): SUCCESS, "in 330 s" (the run's own time). The
     record was H's, `finished`.
  3. **remove, no word** (`36496314692809`): a dry run (`72568573687355`, "in 46 s") through the Job, and its word.
  4. **The word** (`874598391179355`): the removal started (`1098149007967820`), and `reattach-g.sh` cancelled the notebook's run
     while the removal was RUNNING (USER_CANCELED). The removal ended SUCCESS: every stage, the project purged, then `install_record`
     with `removed: true`. The record read back as absent.
  5. **remove again, after the removal had ended** (`754869553346213`). **The gap is closed:**
     - "run 1098149007967820, the Job's latest, was the removal of this install: its steps follow";
     - its steps, then "SUCCESS, in 84 s";
     - DONE "removed this install, and … is gone", and the "remove leaves" row.

     No run was started: the Job's latest run was the removal before and after.
  6. **What the removal left:** every bundle root absent (`roots-after-h-remove.txt`), and the catalog's grants equal to F's listing
     after its removal (`grants-after-h-remove.json`).
  7. **Installed again** (`468335797504755`, Job run `186249739626901`, "in 289 s"). The record is H's, `finished`. **v4 now runs
     release H.**

  Token scans: 0 token-like strings in each of H's four cap-deploy logs.

## Clean room 4a follow-up 4: pre-flight 6 on a re-run
**Claim:** after this environment's finished install, pre-flight 6 no longer advises saving the published coding-agent config
"before step 4 replaces it" (4a log row 16). At that point the config is the install's, unless someone has published another since.

**What it does:**
- **The OK case:** check 6's second line reads this environment's install record (the same `install_of` as check 3's #188
  exemption), but only when a config is published.
  - The record must be one cap-deploy reads (`cap_deploys_record`), and **finished**. Its final plan had no changes, so the kit's
    config was the published one then.
  - The line then reads OK: "published: this install's, unless someone has published another since", naming the record, its
    release and its finish time. The doc's "save it first" words aren't shown.
- **The INFO case** ("published: step 4 replaces it" and the doc's words, as before):
  - no record (with no note, as on a first install);
  - a started install, whether or not Terraform's apply has started. Each gets a note naming the record and why;
  - another environment's record (noted);
  - a record cap-deploy wouldn't read (noted).
- **Why not `terraform_apply_started_at`** (the verifier, #230): cap-deploy writes it before the apply. A failed apply leaves
  someone else's config imported but not replaced, and an OK there would drop the advice just before the next run replaces it.
- **The doc:** `docs/prerequisites.md` row 6 says so. The block can't tell, and still prints "step 4 replaces it". `preflight()`'s
  docstring lists check 6 among its departures from the block.

**Tests (`ops/tests/test_bootstrap.py`, 8 new; 528 ops tests pass):**
- seven record cases: finished with the field, finished without it, started with the field set, started with it null, a malformed
  field, another environment's, and none;
- nothing published: no extra record read (check 3's only).

**14 of 14 mutants killed**, across the two rounds:
- any status read as OK;
- the record check, the note, or the hedge dropped;
- a note on no record;
- the apply's time shown;
- the record read before the config;
- OK left as INFO;
- the first round's six.

**Limit:** after the notebook's remove, the record is gone, and the config left published is the removed install's. Check 6 still
reads "save it first" then, as on 4a's timed re-run (the plan keeper, #230).

**Not proved in a workspace yet.** The next `check` on `harness-sandbox-test` (its record finished at 2026-11-27T03:17:23Z),
with a release that has this change, should read row 6 OK.

**Dropped from the same follow-up:** the developer page "nit" (4a re-run log row 1). The rendered page does arrive with its three
values filled in, as its first paragraph says.

## kit.yaml values rendered into SQL must be plain names or numbers (2026-11-27, the owner's ask, from PR-10's consumer list)
**The hole on main:** some kit.yaml values go into SQL that runs as cap-ci:
- **the views' SQL** (`t0/`, `traces/` and `eval_results/*.sql.tftpl`): the catalog and `terraform.trace_table` as unquoted
  identifiers, and the workspace ID inside a string literal. Only `trace_table` had a check, "exactly two dots", so
  `cat.sch.tbl/**/UNION/**/SELECT/**/1` passed, and so would a catalog holding `--`;
- **the alerts' SQL** (the verifier, #238): bundle values from kit.yaml's `bundles:` go unquoted into `query_text` in
  `bundles/telemetry` and `bundles/evals` `resources/alerts.yml`. That's the catalog and thirteen thresholds, checked only for being one
  line. With no `run_as`, an alert runs as its owner, cap-ci. Its mail sends the query's rows, so a threshold such as
  `"0 HOURS OR true UNION ALL SELECT …"` would mail anything cap-ci can read.

**The fix:**
- **Terraform's views** (`kit.tf` `kit_sql_patterns`, one precondition in `outputs.tf`) refuse before any apply:
  - a catalog that isn't `^[A-Za-z0-9_]+$`;
  - a workspace ID that isn't digits;
  - a trace table that isn't three parts, each `[A-Za-z0-9_]+` or backticked with no backtick or newline inside. A backticked part
    is SQL's own quoting, and main could already name `` `my-cat`.s.t ``; the owner's spec keeps it.

  The raw kit.yaml value is checked, so a missing key is named once, by its own check, not again through its placeholder.
- **`trace_view_days`** is now 1 to 365.
- **`sensitive_tool_pattern`** keeps its existing refusal of `'` and `\`, rather than escaping. It goes into an `RLIKE` string
  literal, where a backslash is regex syntax too, so an escape can't be both safe and meaningful.
- **The alerts** (`modules/bundle-vars`): `sql_catalog` and `sql_numbers` name a problem, which cap-deploy and CI refuse before any
  stage, for a catalog that isn't a plain name and for any of the thirteen thresholds that isn't a bare number (`^[0-9]+([.][0-9]+)?$`).
  A bundle's own defaults are the kit's and aren't checked.
- **The notebook** (`ops/bootstrap.py` `NAME`, `CATALOG`, `TABLE`) refuses a catalog or trace table that isn't plain names, with a
  STOP before the admin check, the catalog lookup and its first write. It takes no backticks, since it splits the name for its grants,
  its confirm word and its `system`-catalog check, which `` `system`.ai.x `` would slip past (the plan keeper).
- **Kept in step by tests:**
  - the notebook's patterns, Terraform's and bundle-vars' (`test_the_notebooks_name_patterns_are_terraforms`);
  - `sql_numbers` against every `${var.x}` the alerts' `query_text` uses (`test_bundle_vars_checks_every_variable_an_alerts_sql_uses`).
- **The adopter docs** name the rule: `docs/prerequisites.md`'s catalog and trace-table rows, the quickstart's `KIT_CATALOG` and
  `KIT_TRACE_TABLE`, and `infra/terraform/workspace/README.md`.

**Every SQL-bound value found, and whether it's covered:**
- **Covered:**
  - the catalog (views, alerts, the Genie space, the eval Jobs' argv);
  - the workspace ID;
  - the trace table;
  - `trace_view_days`;
  - `sensitive_tool_pattern`;
  - the thirteen alert thresholds: `canary_missing_hours`, `eval_alert_window_hours`, `fast_burn_factor`, `infra_error_min_trials`,
    `infra_error_rate_max`, `min_requests_fast`, `min_requests_slow`, `runaway_requests_per_hour`, `session_alert_loop_rate_max`,
    `slow_burn_factor`, `success_slo`, `ttfb_p95_ms`, `usage_freshness_minutes`. The verifier's second round found `ttfb_p95_ms`,
    which a `[a-z_]` scan had missed for its digits; the test now matches digits too and refuses a `query_text` that isn't a `|`
    block.
- **Not SQL that cap-ci runs:**
  - `trace_row_filter_function` and the ABAC policies' `when_condition` are API fields;
  - the command center's queries pass the catalog as a parameter (`IDENTIFIER(:catalog)`) and run as the signed-in admin;
  - the dashboards hold no `${…}`;
  - alerts' `display_name`, `custom_description`, emails, crons, pause states and warehouse IDs are API fields.
- **Not audited here:** the eval Jobs' other argv values (reviewers, versions, the suite path) reach kit Python, and none was seen
  in SQL text. The suite path is PR-10's.

**Tests:**
- **Terraform:** 52 runs in `tests/kit.tftest.hcl` pass. They include a backticked hyphenated part that plans and reaches the view,
  and a stray backtick that's refused. Each bad fixture's message was read once by hand, each failing on its own check; a missing or
  empty kit.yaml gets no second message. Dev's `config/dev/kit.yaml` passes (`env_kit.tftest.hcl`).
- **bundle-vars:** 20 runs pass, including the catalog and a SQL-carrying threshold named exactly, with 48, 0.99, 14.4 and 60000 passing.
- **The notebook:** five refusals that stop before the admin check and the catalog lookup, the patterns test, and the alert-variable
  test. 545 ops tests pass.
- **16 of 16 mutants killed** over three rounds (the last, `ttfb_p95_ms` left out of the list):
  - each Terraform pattern made permissive;
  - the backticked part taking anything;
  - the bound dropped;
  - the precondition dropped;
  - a threshold left out of `sql_numbers`;
  - the numbers and the bundle-vars catalog unchecked, or given hyphens;
  - the notebook's catalog check dropped (it first survived, because the catalog lookup's own stop matched the old message);
  - the notebook's patterns given hyphens.

**Proof:**
- **4a's stored kit.yaml passes:** `harness-sandbox-test`'s `releases/config/prod/kit.yaml` was read, not applied, and planned as a
  scratch fixture, removed afterwards. Its catalog is `harness_sandbox_test_catalog`, its workspace ID `7474655965767547`, its trace
  table `uaigw_shared_traces.traces.unity_gateway_otel_spans`, and it sets no thresholds.
- **Dev's plan:** the PR's terraform-workspace plan reads "No changes".

## A bundle can't override the install's identities or derived values (2026-11-27, the verifier on #242, the owner's ask)
**The hole on main:** `modules/bundle-vars` takes a bundle variable from kit.yaml's `bundles.<b>.<k>` first, then the top-level key.
Only `environment` and `kit_commit` were reserved, and even their overrides were used as the value. So
`bundles.evals.eval_application_id: <cap-ci's ID>` made every eval Job run as cap-ci. The same went for the other kit SPs' IDs
(`ci_application_id`, `probe_application_id`, `trial_application_id`), the catalog, `kit_folder` and the derived `trial_secret`.
cap-deploy reads two of them too: it checks its own identity against core's `ci_application_id` and finds the install record through
core's `kit_folder` (`ops/cap_kit_ops/deploy.py:1204`, `:1213`). kit.yaml is one of PR-10's change-set inputs, so an approved change
could carry one.

**The fix:** `reserved` now holds the kit SPs' IDs, the catalog, `kit_folder` and the derived values:
- **set once at kit.yaml's top level:** `catalog`, `kit_folder`, `ci_application_id`, `probe_application_id`, `eval_application_id`,
  `trial_application_id`, plus `image_publisher_client_id` and `provisioning_client_id`;
- **derived:** `environment` (the environment's name), `kit_commit` (the deploy's), `trial_secret` (`<catalog>.cap_secrets.cap_trial_oauth`).

A reserved key under `bundles.<b>` is a problem, which cap-deploy and CI refuse before any stage. Its override is never used as the
value either: the bundle keeps the top-level or derived one. A reserved key with no top-level value falls to null, and the bundle's
"needs" problem refuses the deploy.

**Not reserved, on purpose:** `warehouse_id` (telemetry's value is meant to differ), and the people keys (`admin_user`, `alert_email`,
`integrity_reviewers`, `session_reviewers`).

No bundle declares `image_publisher_client_id` or `provisioning_client_id` today (they're Terraform's), so setting one per bundle
already reads "has no variable" and now also names the rule. Reserving them covers a later bundle variable of exactly that name, and
only with a `shared_keys` entry for it too: without one, the bundle's "needs" problem would ask for the override that `reserved`
refuses.

**Tests** (`modules/bundle-vars/tests/bundle_vars.tftest.hcl`, run `identity_and_derived_keys_cant_be_set_per_bundle`; 21 runs pass):
- **one fixture, not one per key** (`kit-bundle-identities.yaml`): it sets every reserved key under a bundle that declares it (the two
  Terraform keys under telemetry). The run compares the set of reserved problems with one exact message per key. Each key is checked on
  its own, so separate fixtures would add nothing; the mutants below show each key matters;
- every override is checked to leave the value alone: the eval Jobs keep `eval-id`, `ci-id`, `trial-id`, the catalog, `kit_folder` and
  the derived secret, `kit_commit` stays unset in a checkout, and admin keeps `probe-id` and `prod`;
- **12 of 12 mutants killed:** each of the 11 reserved keys dropped, and the override still used as the value.

**Dev's plan** (the PR's CI):
- Dev's `config/dev/kit.yaml` sets none of these keys per bundle, and its problems are `[]`. 261 `ops/tests/test_deploy.py` tests pass.
- terraform-workspace run `46074110266`: "No changes".
- bundles run `46074110502`: core 0/0/0 (21 unchanged), admin 0/0/0 (2), telemetry 0/0/0 (8). Evals is 0 add, 3 change, 0 delete:
  the three harbor Jobs' `--kit-commit`, which every PR's plan shows.

## PR-2b-3b: the notebook's approve, apply, approvals-table and repin (2026-11-28; the owner's GO on 2b-3's mechanics)
**Claim:** the bootstrap notebook starts every 2b-3a run of `cap-deploy-<env>` and checks what each leaves:
- approve plans a change, shows its envelope, and inserts the approval as the person who types its word;
- apply applies it, and shows an upgrade's command-center step as its own row;
- approvals-table gives an older install its table;
- repin moves the pin to a recreated table.

Nothing is proved in a workspace yet: 2b-4 runs these on harness-sandbox-test's install of `d7e7361`, with Austin's go.

**The Job** (`deploy_job`, through `reset_job`, split out of `install_job`; `finish_install` likewise):
- Job parameters `change` and `plan_run` (empty by default), passed as `--change-id={{job.parameters.change}}` and
  `--plan-run={{job.parameters.plan_run}}`;
- `--approvers-group <SCIM id>` as a literal, from `identities.json`'s `approvers_group`, which cap-deploy binds (`JOB_BOUND`). A
  Job can't be made without the group: prepare makes it first.

**approve** (two runs of the notebook, like remove's dry run):
- **Its gate:** this release checked and both copies stored, the kit's identities and the approvers group. Anything else TODO or FIX
  is listed, not enforced. It plans and inserts a row, and deploys nothing.
- **The change** (`read_change`): `cap_ops/changes/<id>/change.json`, read as data. Its id and environment must be this change's and
  this environment's, with a base and a tree of SHA-256s. Its tree's release must be the release typed here.
- **A change the record already names as applied is refused** (the owner's nit): apply's short-circuit keys on the id and the release,
  so a redrafted change under an old id would do nothing. If that change's command-center step is still owed, the stop says to run
  apply again instead.
- **Without the word:**
  1. the Job, idle, is reset to this release, and a plan run of the change starts and is watched;
  2. its envelope is read (`plan_envelope`) and shown per stage: counts, and every delete, replace or forget by key;
  3. the change's flags are shown, and what the envelope doesn't cover;
  4. **on an upgrade** (the base's release isn't the tree's), what it adds: every bundle uploads the release's files, even with nothing
     to change, and last, after the record moves, `bundle run cap_admin`; if that fails, the change stays applied, and apply run again
     finishes it;
  5. the word is **`approve <id> <envelope12> after plan run <run>`**.
- **The release's own rules, loaded from its stored zip** (`release_module`): `envelope.py` and `approvals.py`, both stdlib only, each
  vouched for by PR-4a-1's chain (the anchor, then MANIFEST, then the file's line) and compiled from those bytes, as the release's
  verifier is. One copy of each rule, never another here. The plan run must be what cap-deploy's `approved_envelope` accepts:
  - this Job's;
  - TERMINATED SUCCESS;
  - mode plan for this change;
  - ended within 24 h;
  - one task, with a log not cut short;
  - one start step, in plan mode on the change's release;
  - exactly one envelope.

  The envelope must pass `verify`, `complete` and `create_only_problems`, and its release, base and tree must be this change's.
- **With the word:**
  - the run it names is read again the same way, and must still hold that envelope;
  - the person must count as apply counts an approver: a direct `Users/` member of the approvers group, read by its recorded ID, never
    through a nested group, and not deactivated (the release's `read_members` and `is_direct_user`). The table is append-only, so a
    row apply would refuse could never be removed: approve refuses it before the insert;
  - the row is inserted as the person on the warehouse (`INSERT INTO IDENTIFIER(:tbl)`, every value a named parameter), then read
    back by change, environment and envelope hash.

  cap-deploy's apply reads the author from the table's history. A `yes`, an old word or another change's word starts a new plan run.
  The same word used twice inserts a second identical row. That's harmless: apply counts the newest valid row (`approvals.approval`),
  and refusing it would also refuse a second approver when the first has left the group.

**apply:**
- **What it runs:** the change and the approved plan run, typed in widgets (`plan_run` must be digits). The Job, idle, is reset to the
  change's release, then started as `{"mode": "apply", "change": <id>, "plan_run": <run>}` and watched.
- **What it checks after:** the record must name the change on this release.
- **An upgrade whose command-center step failed** (PR-2b-3a-2):
  - the run is FAILED, its `done` reads `failed: "admin_code", applied: true`, and the record names the change;
  - the notebook shows `apply` DONE, then a **`command center` FIX** row: "the command center still runs the old code", to fix by
    running apply again with the same change and plan_run. That resumes the step alone, under the same approval;
  - any other failure stops, as before.
- **A run that deployed the code** shows `command center` DONE, with "(finished by this run)" when it resumed the step.

**approvals-table** (an install from before 2b-1b):
- **Its rule:** a finished install with no pin. The word is `create approvals table for <env> on <release12>`.
- **With the word:** the Job, idle, is reset to this release, and runs cap-deploy's approvals-table mode. The record must then pin the
  table, and its release stays the installed one.
- **On a pinned install:** ALREADY.

**repin** (the owner's re-pin path):
- **When it moves the pin:** only to a recreated table that apply would accept. The release's `read_table` reads it, as cap-deploy
  does, and `table_problems` and `history_problems` must pass (appendOnly, row tracking, autoCompact off, the log's retention, a history
  from version 0). Then its history must be its creation alone: a table with approvals in it isn't new.
- **The word:** `repin <env> <old12> to <new12>`.
- **The write:** it waits for cap-deploy to be idle, since an apply going would move the record under it (the verifier). Then the
  record is re-read, written as the person, and read back. `cap_deploys_record` must accept it, and every other field stays as it was,
  `admin_code_at` included.

**Tests: `test_bootstrap.py`, 32 new**, plus the install-spec test for the new parameters and argv:
- **approve:**
  - the plan run, the envelope rows and the word;
  - the word inserting the row as you and reading it back;
  - words that can't approve (another hash, not a member, a nested member, deactivated, a day old), envelopes that can't be
    approved, and a tampered or partial envelope;
  - a plan run apply wouldn't accept (no task, another mode, another release, two starts);
  - the release typed, the change read by id, and a change of another id or environment;
  - a word for another change, a run of another Job or change, two envelopes, a failed plan run, and a row that doesn't read back;
  - an applied id refused (and the owed hint);
  - an upgrade's preview, and none for an inputs-only change.
- **apply:**
  - the run's parameters, a record that doesn't name the change, and the plan run's form;
  - an upgrade whose command-center step failed (DONE plus FIX);
  - three failed runs that aren't an applied change (stop), and a re-run that finishes the step.
- **approvals-table:** the word, the run, the pin, ALREADY, and no finished install.
- **repin:** the word, the move, a table with history, ALREADY, four tables apply would refuse (not append-only, no retention,
  another table's log, a history that doesn't start at its creation), and an active run.
- **The release carries the envelope reader** the notebook loads.

**A fake that answered wrongly:** the test workspace's SQL fake matched an approval's read-back to the secret-expiry count before its
own branch, so every read-back counted 0. `test_the_word_inserts_the_approval_as_you_and_reads_it_back` failed on it, and
`test_an_approval_that_doesnt_read_back_says_so` passed for the wrong reason. The approvals branch now comes first. Both mean what
they say, and the read-back mutant is killed by the second. Its `DESCRIBE HISTORY` now answers through the Statement API, as
`approvals.sql` reads it, with version 0 a `CREATE TABLE` and the properties Terraform sets (the verifier).

**Mutants:** 44 of 44 killed, all run once the fake was fixed:
- the Job spec's parameters and bound group, and `read_change`'s checks;
- `plan_envelope`: the run, its age, its task, its start step (any, its release, its count), the envelope count, `verify`,
  `complete`, create-only and this change's;
- approve: the word's hash and change, the member check (off, the active flag off, a nested group counted), the read-back, the
  applied-id refusal and its hint, and the upgrade preview never or always shown;
- apply: the plan run, the record, the parameters, the stale-run reading (off, without `applied`, for any failure, for a record that
  doesn't name the change), and no `command center` DONE row;
- approvals-table: its word, its pin, a finished install;
- repin: its history, `table_problems` off, `history_problems` off, not waiting for idle, its word and ALREADY.

**A limit (the verifier):** `read_members` reads the group with one SCIM read, unpaged. If the API pages a large group's members,
a real direct member could be missed. approve and apply share the code, so both would refuse, which fails closed.

**Not proved in a workspace (2b-4):**
- approve's plan run, its envelope read back through `runs/get-output` as the admin, and the insert as a person on the warehouse;
- the approvers group's members read as the admin through the account-SCIM proxy (prepare reads it the same way), and `read_table`
  as the admin on the warehouse;
- apply's run, approvals-table's `-target` on `d7e7361`'s install, and repin against a really recreated table.

## approve's preview names access changes, and splits long lists (2026-11-28; the owner's follow-up on #265)
**Claim:** before an approver types the word, approve's preview names every change to who can do what, by key, beside every delete
and replace. A long list goes over several rows, never cut at 600 characters. The plan run and the word are unchanged.

**The rows**, per stage:
- `envelope <stage>`: the counts by action;
- `envelope <stage> deletes and replaces`, then `(2)`, `(3)` and so on: every delete, replace, recreate and forget, by key;
- `envelope <stage> access`, split the same way: every other change, a create or update, to an address that changes access (the input
  diff's `changes.ACCESS_KEYS` is the same idea).

  On the Terraform side, the types `databricks_grant`/`databricks_grants`, any `*_permissions`, `databricks_access_control_rule_set`,
  `databricks_entitlements`, `databricks_group_member` and `databricks_policy_info`, and `restful_resource` (the coding-agent config),
  with module prefixes stripped, a `for_each` key with dots in it included (the verifier). On the bundle side, any `.permissions` or `.grants` key, and every model service, whose config holds
  its rate limits. That's a little wider than the owner's list, which named grants, permissions, rule sets, the config and rate limits:
  entitlements, group memberships and ABAC policies change access too.
- Each row's detail is JSON of at most `ROW_MAX` (600) characters. One key too long for a row alone gets a row of its own, whole,
  the one row over the cap: nothing is ever cut (the verifier).

**Tests:** 4 new in `test_bootstrap.py`:
- each kind named by key, in the envelope's order, with a job update not named. A revoked grant and a removed group member are
  named in the deletes row (the owner: a delete changes access as surely as a create);
- 60 grant updates split over rows, each within the cap, together the whole list in order;
- a module address whose `for_each` key has dots, named by its type;
- a 700-character address, shown whole in a row of its own, between the rows around it.

The first approve test now reads the counts and the deletes from their own rows.

**Mutants: 11 of 11 killed:**
- access never named, grants only, the config unnamed, bundle permissions unnamed, model services unnamed;
- module prefixes kept, or their indexes unread;
- rows cut, not split, and a long item cut;
- deletes listed as access, deletes not listed.

**Not proved in a workspace:** what a real upgrade's envelope lists (2b-4).
