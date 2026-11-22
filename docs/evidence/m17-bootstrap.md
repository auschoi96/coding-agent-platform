# M17 PR-4a: the bootstrap notebook (2026-11-22)

The bootstrap is the notebook a workspace admin runs, on serverless, to install the kit from a release (PR-0,
`docs/evidence/m17-release.md`). It prepares everything cap-deploy (`docs/evidence/m17-cap-deploy.md`) needs, and deploys nothing
itself. It's built in steps:
- **4a-1:** the release intake and its check (this file, so far);
- **4a-2:** the prerequisites: the kit SPs, cap-ci's grants, cap-trial's secret, kit.yaml;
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
client write is recorded. They cover:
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

### Proof on the PR head
(To come: prepare twice, the wheel's SHA-256 against release.yml's, and two refusals.)
