Extend `evals/harbor/build_wheel.py` to build and verify self-contained kit release archives anchored solely by `MANIFEST`'s SHA-256:

1. **Release writing (`--write-release <zip> [--commit <rev>]`, replacing `--write-manifest`):**
   - Read every tracked file strictly from the commit's git objects (never working-tree edits), refusing symlinks, submodules, or a tracked root `MANIFEST` or `COMMIT`.
   - Include a generated `COMMIT` file (`100644`, containing `f"{sha}\n"`) in `MANIFEST` (`<git mode> <sha256> <path>\n` per file, sorted, excluding `MANIFEST` itself).
   - Write a deterministic zip archive at `out` containing all listed files plus `MANIFEST`, and write the anchor sidecar beside it.
2. **Release unpacking and verification (`--verify-release <zip or folder> --expect <sha256> [--into <new folder>]`):**
   - Refuse an existing destination folder and validate every stored archive path before extracting.
   - Validate `expect` as a 64-character lowercase hex digest, verify `MANIFEST`'s SHA-256 equals `expect`, check every listed file's type/containment/SHA-256, verify the full directory tree contains no symlinks, unlisted files, empty/unlisted directories, or unreadable directories, and verify `COMMIT` is listed and holds a 40-hex commit SHA + newline.
3. **CLI (`main()`):**
   - Require `--commit` only with `--write-release`; require `--verify-release` and `--expect` together, and `--into` only with `--verify-release`.
   - Verify a directory in place, or unpack a zip into `--into` (or a temporary folder) and verify.

## Interface
- **Module names and return shapes (`evals/harbor/build_wheel.py`):**
  - `release_files(repo, commit)` -> 3-tuple `(sha, files, manifest_bytes)` where `sha` is the 40-hex commit SHA, `files` is the sorted list of release files (including `COMMIT`), and `manifest_bytes` is the encoded `MANIFEST` bytes.
  - `write_release(repo, out, commit)` -> 3-tuple `(sha, published_anchor, count)` where `published_anchor` is `MANIFEST`'s SHA-256 hex digest and `count` is the number of files in `MANIFEST` (including `COMMIT`); also writes `<out without .zip>.manifest.sha256` containing `f"{published_anchor}  MANIFEST\n"`.
  - `unpack_release(archive, dest)` -> unpacks files without setting executable bits (`st_mode & 0o111 == 0`) so executable modes come from `MANIFEST`.
  - `verify_release(repo, expect)` -> 2-tuple `(sha, count)`.
- **Exact refusal messages (`SystemExit`):**
  - Writing (`release_files` / `write_release`, before writing `out`): tracked symlink (`"is a symlink"`), submodule (`"is a submodule"`), tracked root `MANIFEST` or `COMMIT` (`"rename it"`).
  - Unpacking (`unpack_release`, before creating `dest`): existing `dest` (`"exists: a release unpacks into a new folder"`), duplicate entry including trailing-slash variants like `"a"` and `"a/"` (`"holds <name> twice"`), file/folder collision such as `"a"` and `"a/b"` (`"holds <name> as both a file and a folder"`), non-plain path such as `..`, leading `/`, `\`, or `//` (`"isn't a plain path"`), control character including NUL (`"has a control character"`).
  - Verifying (`verify_release`): anchor mismatch (`"isn't the release's published"`), file hash mismatch (`"doesn't match MANIFEST's SHA-256"`), missing listed file (`"the release doesn't have it"`), extra file (`"isn't in MANIFEST"`), symlink (`"is a symlink"`), empty directory (`"holds no file MANIFEST lists"`), unreadable directory (`"can't read"`), modified `COMMIT` (`"COMMIT doesn't match MANIFEST's SHA-256"`), `COMMIT` absent from `MANIFEST` (`"doesn't list COMMIT"`), non-SHA `COMMIT` (`"isn't a full commit SHA"`).
- **CLI output and exit codes:**
  - `--commit` without `--write-release`: exit `2` with `"--commit goes with --write-release"` on stderr.
  - `--verify-release` success: exit `0` with `f"commit {sha}, {count} files"` on stdout; anchor mismatch: exit `1` with `"isn't the release's published"` on stderr.

The repository is in /app.
