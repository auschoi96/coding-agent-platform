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
