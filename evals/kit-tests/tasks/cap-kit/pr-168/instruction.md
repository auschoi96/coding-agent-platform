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

The repository is in /app.
