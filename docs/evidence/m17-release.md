# M17 PR-0: the kit release, 2026-11-22

cap-deploy (PR-2a) will deploy from a release, not a checkout. This change fixes what a release is and how it is checked, before
anything trusts one.

## The release
- **The zip**, `cap-kit-<commit[:12]>.zip`:
  - holds every file the commit tracks, plus `COMMIT` (the full SHA and a newline) and `MANIFEST`. MANIFEST has one
    `<git mode> <sha256> <path>` line per file, COMMIT included, sorted (#166's format);
  - is written by `build_wheel.py --write-release <zip> [--commit <rev>]` from the commit's objects. Neither the index nor the
    working tree reaches it;
  - is sorted, has fixed times and no folder entries, so the same commit gives the same bytes with the same zlib;
  - can't be written for a commit that tracks a root `MANIFEST` or `COMMIT`, a symlink or a submodule: the writer refuses such a
    commit before it writes anything.
- **The anchor**, `cap-kit-<commit[:12]>.manifest.sha256`: `<sha256 of MANIFEST>  MANIFEST`. It is the release's only identity.
  The admin confirms it in the bootstrap, and cap-deploy gets it as its `release` parameter. Because COMMIT is listed in MANIFEST, a
  well-formed but wrong commit fails its hash.

## The check (`--verify-release <zip or folder> --expect <sha256> [--into <new folder>]`)
1. With a zip, `unpack_release()` checks every stored name before extracting, because zipfile's extractall quietly rewrites unsafe
   names and its `filename` stops at a NUL. It refuses:
   - absolute paths, `..`, empty parts, backslashes and control characters (NUL included);
   - a name stored twice, or as both a file and a folder;
   - an existing target folder.
2. MANIFEST's SHA-256 must equal `--expect`, before anything is parsed.
3. Every line is parsed with #166's rules.
4. Every listed file must be a regular file inside the release that matches its SHA-256.
5. Nothing else may be there: no unlisted file (MANIFEST is the only exemption), no symlink, no folder without a listed file. A
   folder the walk can't list is refused, not skipped (the verifier's probe: an extra file in a `0311` folder had passed).
6. COMMIT must be listed and must be a full SHA.

Run it from trusted code, never from the `build_wheel.py` inside the release being checked, because a tampered copy could report
anything. release.yml runs the reviewed commit's copy. cap-deploy will run the copy its own installed wheel carries (PR-2a).

## release.yml
Hosted `ubuntu-24.04`, no workspace access, `contents: read`.
- **Check job** (pull requests that change the writer, a `v*` tag, a manual run):
  - a tag's commit (`HEAD`, the commit the writer packs) must be on `main`, so the writer and the checker are reviewed code;
  - it writes the release, verifies it against its anchor, and builds the prod and dev eval wheels from it and from the checkout,
    which must be byte-identical (`cmp`);
  - a copy with one changed file must be refused.
- **Publish job** (a tag only, `contents: write`): it repeats the main check, writes the release again, requires the check job's
  anchor, verifies it, and runs `gh release create` with the zip and the anchor file. A manual run builds and checks the ref it's
  dispatched on, and never publishes.
- The negative step requires the named refusal ("README.md doesn't match MANIFEST's SHA-256"), not just any failure.
- Accepted as is:
  - a foreign zip whose explicit folder entry follows that folder's files is refused as a duplicate (the writer writes no folder
    entries);
  - the pull-request trigger watches the writer and the workflow, not the tests, which evals-tests runs.

## Proof
- **Tests:** 54 in `evals/harbor/tests/test_build_wheel.py`. They pass on macOS (Python 3.12.5) and on Ubuntu 24.04 (Python
  3.12.3, git 2.43.0). The eval suite passes 294, with 49 Linux-only skips on macOS. They cover:
  - #166's tests, which now go through the real path (write the zip, unpack it, build);
  - a release that verifies, and the same commit writing the same zip;
  - 9 refusals: a wrong anchor, a changed file, a missing file, an extra file, a symlink, an empty folder, a changed COMMIT that is
    still 40 hex, a COMMIT missing from MANIFEST, and a COMMIT that isn't a SHA;
  - 10 unsafe zip names (a raw NUL, and a name stored twice or as both a file and a folder, among them), refused before anything
    is unpacked; an existing target folder; a folder the check can't read;
  - the writer refusing a tracked root COMMIT, with no zip left behind;
  - the CLI's exit codes;
  - the kit's own HEAD: verified, and its wheels byte-identical to a checkout's.
- **release.yml's check job, rehearsed on Ubuntu 24.04, as root,** on a commit of this change (694 tracked files):
  - the release (695 files with COMMIT) verified;
  - the release's prod and dev wheels equalled the checkout's, byte for byte (`cmp`);
  - a changed `README.md` was refused: "README.md doesn't match MANIFEST's SHA-256".
- **The tag gate, rehearsed** on a temp repository: main has two commits and a side branch one, and a clone of it stands in for the
  runner. The step's shell:
  ```
  v-on-main -> exit 0
  ::error::v-on-side isn't a commit on main: a release is built from reviewed code only
  v-on-side -> exit 1
  shallow clone (no fetch-depth 0), commit on main but not the tip:
  ::error::v-older isn't a commit on main: a release is built from reviewed code only
  v-older -> exit 1
  ```
  So the gate depends on `fetch-depth: 0`. A shallow checkout refuses every tag that isn't main's tip, which fails closed.
- **No new action:** release.yml uses only `actions/checkout`, at the SHA every workflow pins. config-check's pin step checks
  `setup-cli` and `setup-terraform`, which this workflow doesn't use. The zip is written with the stdlib `zipfile` module through
  the wheel's own `entry()`, because `python3 -m zipfile -c` can't fix times or modes, so its zip wouldn't be reproducible.
- **A release of `main` (`22ffe2a`) under macOS `/usr/bin/python3` 3.9.6:**
  - 693 files, MANIFEST SHA-256 `99c9c481…8d693316`;
  - it verified, and its dev wheel was `0.1.0+532ed0d7e42c`. That is the wheel the regression Job's deployed spec names
    (`databricks jobs get`, after #167's deploy);
  - a wrong anchor exited 1, naming it.

Reviewed before the commit:
- design: the M17 coach and plan keeper (PR-0 before PR-2a; COMMIT bound to the anchor; the checker from trusted code; publishing
  only on a tag) and the verifier, who tested the zip behaviour and found the folder entries, the unsafe-name rewrite and the circular
  trust on a tag;
- code: see the pull request.
