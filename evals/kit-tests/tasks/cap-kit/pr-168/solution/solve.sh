#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/evals/harbor/build_wheel.py b/evals/harbor/build_wheel.py
index a22bca7..f79c702 100644
--- a/evals/harbor/build_wheel.py
+++ b/evals/harbor/build_wheel.py
@@ -14,11 +14,17 @@ so a change gives a new file name, which serverless installs fresh, and the same
 same bytes).
 
 Two sources. A git checkout (or worktree) ships what git tracks, with the index's modes and the working tree's bytes. A release, which
-has no .git, ships what its MANIFEST lists, hash-checked, with MANIFEST's modes; --write-manifest writes that file for a commit. A
-release of a commit builds the same wheel as a clean checkout of it.
+has no .git, ships what its MANIFEST lists, hash-checked, with MANIFEST's modes. A release of a commit builds the same wheel as a
+clean checkout of it.
+
+A release (M17 PR-0) is a zip of the commit's files plus COMMIT (its full SHA) and MANIFEST (one "<git mode> <sha256> <path>" line
+per file, COMMIT included). MANIFEST's SHA-256, published beside the zip, is its only anchor: --verify-release checks it first, then
+everything else. Run the check from trusted code (the reviewed checkout that built the release, or cap-deploy's installed copy),
+never from the build_wheel.py inside the release being checked.
 
     python3 evals/harbor/build_wheel.py --out bundles/evals/dist [--kit-tests]
-    python3 evals/harbor/build_wheel.py --write-manifest <file> [--commit <rev>]
+    python3 evals/harbor/build_wheel.py --write-release <zip> [--commit <rev>]
+    python3 evals/harbor/build_wheel.py --verify-release <zip or folder> --expect <sha256> [--into <new folder>]
 """
 
 import argparse
@@ -26,9 +32,11 @@ import base64
 import fnmatch
 import hashlib
 import io
+import os
 import re
 import subprocess
 import sys
+import tempfile
 import zipfile
 from pathlib import Path
 from typing import NoReturn
@@ -45,6 +53,8 @@ FIXED_TIME = (1980, 1, 1, 0, 0, 0)
 # A release's file list, at its root: one "<git mode> <sha256> <path>" line per file the commit tracks, sorted by path. It doesn't list
 # itself.
 MANIFEST = "MANIFEST"
+# Beside MANIFEST in a release, listed in it: the commit the release was made from (the full SHA and a newline).
+COMMIT = "COMMIT"
 MODES = {"100644": False, "100755": True}
 REFUSED_MODES = {"120000": "a symlink", "160000": "a submodule"}
 SHA256 = re.compile(r"[0-9a-f]{64}")
@@ -115,9 +125,9 @@ def git_files(repo: Path, roots: list[str]) -> list[tuple[str, bool, bytes]]:
     return files
 
 
-def manifest_files(repo: Path, roots: list[str]) -> list[tuple[str, bool, bytes]]:
-    """Every line is checked before any file is read (a symlink or submodule line anywhere refuses the build; the writer never writes
-    one); then each shipped file must be a regular file inside the release that matches its SHA-256. An unlisted file isn't shipped."""
+def read_manifest(repo: Path) -> list[tuple[str, bool, str]]:
+    """Every MANIFEST line, checked before any listed file is read: (path, executable, sha256). A symlink or submodule line anywhere
+    refuses it; the writer never writes one."""
     raw = (repo / MANIFEST).read_bytes()
     try:
         text = raw.decode()
@@ -141,25 +151,74 @@ def manifest_files(repo: Path, roots: list[str]) -> list[tuple[str, bool, bytes]
         if path <= previous:
             refuse(f"{where}: {path} is out of order or repeated (MANIFEST is sorted by path, one line per file)")
         previous = path
-        if wanted(path, roots):
-            listed.append((path, is_executable, digest))
+        listed.append((path, is_executable, digest))
+    return listed
+
+
+def checked_file(repo: Path, root: Path, path: str, digest: str) -> bytes:
+    """A listed file's bytes, if it is a regular file inside the release (root, resolved) that matches its SHA-256."""
+    src = repo / path
+    try:
+        real = src.resolve(strict=True)
+    except (OSError, RuntimeError):
+        refuse(f"{path}: MANIFEST lists it, and the release doesn't have it")
+    if not real.is_relative_to(root):
+        refuse(f"{path} leads outside the release, to {real}")
+    if src.is_symlink() or not real.is_file():
+        refuse(f"{path} isn't a regular file")
+    data = real.read_bytes()
+    if hashlib.sha256(data).hexdigest() != digest:
+        refuse(f"{path} doesn't match MANIFEST's SHA-256: the file changed after the release was made")
+    return data
+
+
+def manifest_files(repo: Path, roots: list[str]) -> list[tuple[str, bool, bytes]]:
+    """A release's files under the roots, each checked. A file MANIFEST doesn't list isn't shipped."""
     root = repo.resolve()
-    files = []
-    for path, is_executable, digest in listed:
-        src = repo / path
-        try:
-            real = src.resolve(strict=True)
-        except (OSError, RuntimeError):
-            refuse(f"{path}: MANIFEST lists it, and the release doesn't have it")
-        if not real.is_relative_to(root):
-            refuse(f"{path} leads outside the release, to {real}")
-        if src.is_symlink() or not real.is_file():
-            refuse(f"{path} isn't a regular file")
-        data = real.read_bytes()
-        if hashlib.sha256(data).hexdigest() != digest:
-            refuse(f"{path} doesn't match MANIFEST's SHA-256: the file changed after the release was made")
-        files.append((path, is_executable, data))
-    return files
+    return [(path, is_executable, checked_file(repo, root, path, digest))
+            for path, is_executable, digest in read_manifest(repo) if wanted(path, roots)]
+
+
+def verify_release(repo: Path, expect: str) -> tuple[str, int]:
+    """Check a whole release against its published anchor, the SHA-256 of its MANIFEST, before any of it is trusted: the anchor first,
+    then every line, every listed file, nothing unlisted (only MANIFEST itself), and COMMIT. Returns the commit and the file count.
+
+    Run it from trusted code (the checkout that built the release, or cap-deploy's own installed copy), never from the build_wheel.py
+    inside the tree being checked: a tampered copy could report anything."""
+    if not SHA256.fullmatch(expect):
+        refuse(f"--expect {expect!r} isn't a lowercase hex SHA-256 (the release's published MANIFEST.sha256)")
+    manifest = repo / MANIFEST
+    if not manifest.is_file() or manifest.is_symlink():
+        refuse(f"{manifest} isn't a regular file")
+    if hashlib.sha256(manifest.read_bytes()).hexdigest() != expect:
+        refuse(f"{manifest}'s SHA-256 isn't the release's published {expect}: not this release, or changed")
+    listed = read_manifest(repo)
+    root = repo.resolve()
+    data = {path: checked_file(repo, root, path, digest) for path, _, digest in listed}
+    known = set(data) | {MANIFEST}
+    parents = {"/".join(p.split("/")[:i]) for p in known for i in range(1, p.count("/") + 1)}
+    def unreadable(error: OSError):
+        refuse(f"can't read {error.filename} ({error.strerror}): every folder of a release must be readable to check it")
+
+    # followlinks=False: a symlinked folder is listed in dirs and refused below. A folder the walk can't list would otherwise be
+    # skipped silently, with whatever it holds unchecked.
+    for top, dirs, files in os.walk(repo, onerror=unreadable):
+        rel = Path(top).relative_to(repo).as_posix()
+        for name in dirs + files:
+            path = name if rel == "." else f"{rel}/{name}"
+            node = Path(top) / name
+            if node.is_symlink():
+                refuse(f"{path} is a symlink, which no release carries")
+            if name in dirs and path not in parents:
+                refuse(f"{path}/ holds no file MANIFEST lists")
+            if name in files and path not in known:
+                refuse(f"{path} isn't in MANIFEST: a release holds only what its MANIFEST lists")
+    if COMMIT not in data:
+        refuse(f"{MANIFEST} doesn't list {COMMIT}: not a release")
+    commit = data[COMMIT].decode(errors="replace")
+    if not re.fullmatch(r"[0-9a-f]{40}\n", commit):
+        refuse(f"{COMMIT} isn't a full commit SHA and a newline")
+    return commit.strip(), len(listed)
 
 
 def repo_files(repo: Path, roots: list[str]) -> list[tuple[str, bool, bytes]]:
@@ -171,10 +230,11 @@ def repo_files(repo: Path, roots: list[str]) -> list[tuple[str, bool, bytes]]:
     refuse(f"{repo} has neither .git (a checkout: the files git tracks) nor {MANIFEST} (a release: the files it lists)")
 
 
-def write_manifest(repo: Path, out: Path, commit: str) -> tuple[str, int]:
-    """Every file the commit tracks (the release carries more than the wheel; the roots apply when it's built), from the commit's objects
-    only: no uncommitted or skip-worktree edit reaches it, and `git archive <sha>` ships exactly what it lists. Returns the full SHA, the
-    one to archive, and the file count."""
+def release_files(repo: Path, commit: str) -> tuple[str, list[tuple[str, str, bytes]], bytes]:
+    """A release of one commit, from the commit's objects only (no uncommitted or skip-worktree edit reaches it): its full SHA, its
+    files sorted by path as (path, git mode, bytes), every tracked file plus COMMIT, and MANIFEST's bytes, which list them all. The
+    roots apply only when a wheel is built from it, since a release carries more than the wheel. Everything is checked before any
+    file is written. The same commit always gives the same MANIFEST."""
     if commit.startswith("-"):
         refuse(f"--commit {commit!r} isn't a revision")
     sha = git(repo, "rev-parse", "--verify", f"{commit}^{{commit}}").decode().strip()
@@ -185,23 +245,59 @@ def write_manifest(repo: Path, out: Path, commit: str) -> tuple[str, int]:
             mode, _, oid = meta.decode().split(" ")
             path = checked_path(raw, sha)
             executable_bit(mode, f"{path} in {sha}")
-            if path == MANIFEST:
-                refuse(f"{sha} tracks a root {MANIFEST}, which a release writes: rename it")
+            if path in (MANIFEST, COMMIT):
+                refuse(f"{sha} tracks a root {path}, which a release writes: rename it")
             entries.append((path, mode, oid))
-    entries.sort()
     blobs = git(repo, "cat-file", "--batch", stdin="".join(f"{oid}\n" for _, _, oid in entries).encode())
-    lines, pos = [], 0
+    files, pos = [], 0
     for path, mode, oid in entries:
         header_end = blobs.index(b"\n", pos)
         header = blobs[pos:header_end].decode().split(" ")
         if len(header) != 3 or header[0] != oid or header[1] != "blob":
             refuse(f"git cat-file can't read {path} ({oid}): {' '.join(header)}")
         start, size = header_end + 1, int(header[2])
-        data = blobs[start:start + size]
+        files.append((path, mode, blobs[start:start + size]))
         pos = start + size + 1
-        lines.append(f"{mode} {hashlib.sha256(data).hexdigest()} {path}\n")
-    out.write_bytes("".join(lines).encode())
-    return sha, len(lines)
+    files = sorted(files + [(COMMIT, "100644", f"{sha}\n".encode())])
+    manifest = "".join(f"{mode} {hashlib.sha256(data).hexdigest()} {path}\n" for path, mode, data in files).encode()
+    return sha, files, manifest
+
+
+def write_release(repo: Path, out: Path, commit: str) -> tuple[str, str, int]:
+    """The release zip at <out>: the commit's files, COMMIT and MANIFEST at its root, sorted, with fixed times (so the same commit and
+    zlib give the same bytes) and no folder entries; and <out without .zip>.manifest.sha256 beside it, the anchor to publish
+    ("<sha256>  MANIFEST", which `sha256sum -c` reads in an unpacked release). Returns the commit, MANIFEST's SHA-256 and the count."""
+    sha, files, manifest = release_files(repo, commit)
+    with zipfile.ZipFile(out, "w") as z:
+        for path, mode, data in sorted(files + [(MANIFEST, "100644", manifest)]):
+            info, data = entry(path, data, executable=MODES[mode])
+            z.writestr(info, data, compresslevel=9)
+    anchor = hashlib.sha256(manifest).hexdigest()
+    out.with_name(out.name.removesuffix(".zip") + ".manifest.sha256").write_text(f"{anchor}  {MANIFEST}\n")
+    return sha, anchor, len(files)
+
+
+def unpack_release(archive: Path, dest: Path) -> None:
+    """Unpack a release zip into a new folder, after checking every name: zipfile's extractall quietly rewrites unsafe names, so the
+    check runs on the archive's own list. Then verify_release() checks what landed."""
+    if dest.exists():
+        refuse(f"{dest} exists: a release unpacks into a new folder")
+    with zipfile.ZipFile(archive) as z:
+        files, folders = set(), set()
+        for info in z.infolist():
+            name = info.orig_filename  # the name as stored: zipfile's filename stops at a NUL
+            plain = name[:-1] if name.endswith("/") else name
+            checked_path(plain.encode(errors="surrogateescape"), str(archive))
+            if plain.startswith("/") or "\\" in plain or any(part in ("", ".", "..") for part in plain.split("/")):
+                refuse(f"{archive}: {name!r} isn't a plain path inside the release")
+            if plain in files or plain in folders:
+                refuse(f"{archive} holds {plain} twice (as a file or a folder)")
+            (folders if name.endswith("/") else files).add(plain)
+            folders.update("/".join(plain.split("/")[:i]) for i in range(1, plain.count("/") + 1))
+        if files & folders:
+            refuse(f"{archive} holds {sorted(files & folders)[0]} as both a file and a folder")
+        dest.mkdir(parents=True)
+        z.extractall(dest)
 
 
 def entry(name: str, data: bytes, executable: bool = False) -> tuple[zipfile.ZipInfo, bytes]:
@@ -261,19 +357,34 @@ def main() -> None:
     p.add_argument("--kit-tests", action="store_true", help="Add evals/kit-tests (the dev target)")
     p.add_argument("--repo", default=str(Path(__file__).resolve().parents[2]),
                    help="The kit repository's root, a checkout or a release (default: this file's)")
-    p.add_argument("--write-manifest", metavar="FILE", help=f"Instead of building, write a release's {MANIFEST} for --commit")
-    p.add_argument("--commit", help="The commit --write-manifest describes (default HEAD)")
+    p.add_argument("--write-release", metavar="ZIP", help="Instead of building, write the release zip of --commit and its anchor file")
+    p.add_argument("--commit", help="The commit --write-release packs (default HEAD)")
+    p.add_argument("--verify-release", metavar="PATH", help="Instead of building, check a release zip (or an unpacked one) against --expect")
+    p.add_argument("--expect", help="The release's published SHA-256 of its MANIFEST")
+    p.add_argument("--into", help="With a zip: unpack it into this new folder (default: a temporary one)")
     a = p.parse_args()
     repo = Path(a.repo).resolve()
-    if a.commit and not a.write_manifest:
-        p.error("--commit goes with --write-manifest; a build reads the checkout or release it's given")
-    if a.write_manifest:
-        sha, count = write_manifest(repo, Path(a.write_manifest), a.commit or "HEAD")
-        print(f"{a.write_manifest}: {count} files of {sha}")
+    if a.commit and not a.write_release:
+        p.error("--commit goes with --write-release; a build reads the checkout or release it's given")
+    if bool(a.verify_release) != bool(a.expect) or (a.into and not a.verify_release):
+        p.error("--verify-release takes --expect (and, for a zip, optionally --into)")
+    if a.write_release:
+        sha, anchor, count = write_release(repo, Path(a.write_release).resolve(), a.commit or "HEAD")
+        print(f"{a.write_release}: {count} files of {sha}; MANIFEST SHA-256 {anchor}")
+    elif a.verify_release:
+        target = Path(a.verify_release).resolve()
+        if target.is_dir():
+            sha, count = verify_release(target, a.expect)
+        else:
+            with tempfile.TemporaryDirectory() as tmp:
+                dest = Path(a.into).resolve() if a.into else Path(tmp) / "release"
+                unpack_release(target, dest)
+                sha, count = verify_release(dest, a.expect)
+        print(f"release {a.expect} = commit {sha}, {count} files")
     elif a.out:
         build(repo, Path(a.out).resolve(), a.kit_tests)
     else:
-        p.error("give --out (build the wheel) or --write-manifest (write a release's file list)")
+        p.error("give --out (build the wheel), --write-release or --verify-release")
 
 
 if __name__ == "__main__":
CAP_KIT_ORACLE_PATCH_EOF
