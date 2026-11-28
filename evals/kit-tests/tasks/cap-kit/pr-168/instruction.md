Extend `evals/harbor/build_wheel.py` to build and verify self-contained kit release archives anchored solely by `MANIFEST`'s SHA-256:

1. **Release writing (`--write-release <zip> [--commit <rev>]`, replacing `--write-manifest`):**
   - Add `COMMIT = "COMMIT"` and `release_files(repo, commit)` reading every tracked file from the commit's git objects only (never working-tree edits), refusing symlinks, submodules, or a tracked root `MANIFEST` or `COMMIT`.
   - Include `COMMIT` (`100644`, containing `f"{sha}\n"`) in the sorted file list and build `MANIFEST` (`<git mode> <sha256> <path>\n` per file, including `COMMIT`, excluding `MANIFEST` itself).
   - Add `write_release(repo, out, commit)` writing the zip at `out` (all files + `MANIFEST`, sorted, fixed timestamp, `compresslevel=9`, executable bits preserved, no folder entries) and writing `<out without .zip>.manifest.sha256` beside it containing `f"{anchor}  MANIFEST\n"`.
2. **Release unpacking and verification (`--verify-release <zip or folder> --expect <sha256> [--into <new folder>]`):**
   - Factor `read_manifest(repo)` and `checked_file(repo, root, path, digest)`.
   - Add `unpack_release(archive, dest)` refusing an existing `dest`, validating every stored `orig_filename` before extraction (no absolute paths, backslashes, `..`, `.`, empty components, unsafe bytes, duplicate paths, or file/folder collisions), and extracting into `dest`.
   - Add `verify_release(repo, expect)`: validate `expect` is 64 lowercase hex chars, verify `MANIFEST` is a regular non-symlink file whose SHA-256 equals `expect`, verify every line and listed file's type/containment/SHA-256, walk `repo` (failing on unreadable directories via `onerror`, never skipping them) refusing any symlink, unlisted file, or empty/unlisted directory, and verify `COMMIT` is listed and contains a 40-hex commit SHA + newline. Return `(commit_sha, file_count)`.
3. **CLI (`main()`):**
   - Require `--commit` only with `--write-release`; require `--verify-release` and `--expect` together, and `--into` only with `--verify-release`.
   - When `--verify-release` points to a directory, verify it in place; when it points to a zip, unpack into `--into` (or a temporary folder) and verify.

## Interface
- **Module names and return shapes (`evals/harbor/build_wheel.py`):**
  - `COMMIT = "COMMIT"`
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
