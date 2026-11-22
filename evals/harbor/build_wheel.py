"""Build the eval Jobs' wheel, cap_kit_evals, with the standard library only (Python 3.9 or later; no pip, build or uv).

bundles/evals runs this as its artifact's build command on the deploying machine and uploads the wheel to the evals_code volume
(workspace.artifact_path); every eval task installs it and runs its script from the installed copy (cap_kit_evals.run), so no task
reads /Workspace at run time (docs/evidence/m15-evals-from-volume.md).

The wheel holds cap_kit_evals/__init__.py and cap_kit_evals/tree.zip: every tracked file of these repository folders, with its
repository path and git's mode: evals/harbor, config, bundles/core/resources and skills. Not config/<env>/kit.yaml, which holds
identities and emails and which no eval task reads. Not policies/claude: trials read the Claude Code drop-ins from the clients volume
Terraform publishes. They're zipped inside the wheel because pip byte-compiles every .py file a wheel installs, which would add
__pycache__ folders to the eval tasks' own files; cap_kit_evals.run unpacks the archive at the task's start. --kit-tests adds
evals/kit-tests, the kit's own test tasks (the dev target only). The version is 0.1.0 plus a hash of the contents (paths, modes, bytes),
so a change gives a new file name, which serverless installs fresh, and the same files give the same name (and, with the same zlib, the
same bytes).

Two sources. A git checkout (or worktree) ships what git tracks, with the index's modes and the working tree's bytes. A release, which
has no .git, ships what its MANIFEST lists, hash-checked, with MANIFEST's modes; --write-manifest writes that file for a commit. A
release of a commit builds the same wheel as a clean checkout of it.

    python3 evals/harbor/build_wheel.py --out bundles/evals/dist [--kit-tests]
    python3 evals/harbor/build_wheel.py --write-manifest <file> [--commit <rev>]
"""

import argparse
import base64
import fnmatch
import hashlib
import io
import re
import subprocess
import sys
import zipfile
from pathlib import Path
from typing import NoReturn

NAME = "cap_kit_evals"
BASE_VERSION = "0.1.0"
ROOTS = ["evals/harbor", "config", "bundles/core/resources", "skills"]
KIT_TEST_ROOTS = ["evals/kit-tests"]
SKIP_PARTS = {"__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache", "dist", ".DS_Store"}
# Terraform's and the bundles' input file: workspace IDs, client IDs and people's emails. No eval task reads it, and cap-eval and every
# trial Sandbox can read the wheel, so it stays out.
SKIP_PATTERNS = ["config/*/kit.yaml"]
FIXED_TIME = (1980, 1, 1, 0, 0, 0)
# A release's file list, at its root: one "<git mode> <sha256> <path>" line per file the commit tracks, sorted by path. It doesn't list
# itself.
MANIFEST = "MANIFEST"
MODES = {"100644": False, "100755": True}
REFUSED_MODES = {"120000": "a symlink", "160000": "a submodule"}
SHA256 = re.compile(r"[0-9a-f]{64}")


def refuse(message: str) -> NoReturn:
    sys.exit(f"build_wheel: {message}")


def executable_bit(mode: str, where: str) -> bool:
    """Regular files only: a symlink or a submodule fails here instead of shipping or vanishing."""
    if mode not in MODES:
        refuse(f"{where} is {REFUSED_MODES.get(mode, f'git mode {mode}')}; the eval wheel ships regular files only")
    return MODES[mode]


def checked_path(raw: bytes, where: str) -> str:
    """A path a MANIFEST line can carry: UTF-8, no control characters."""
    try:
        path = raw.decode()
    except UnicodeDecodeError:
        refuse(f"{where}: the path {raw!r} isn't UTF-8")
    if any(ord(c) < 0x20 or ord(c) == 0x7F for c in path):
        refuse(f"{where}: the path {path!r} has a control character")
    return path


def wanted(path: str, roots: list[str]) -> bool:
    """The wheel's filter, the same for both sources."""
    return (any(path == r or path.startswith(r + "/") for r in roots) and not SKIP_PARTS & set(path.split("/"))
            and not path.endswith(".pyc") and not any(fnmatch.fnmatchcase(path, pattern) for pattern in SKIP_PATTERNS))


def git(repo: Path, *args: str, stdin: bytes = b"") -> bytes:
    """safe.directory on the command line lets a CI container read a checkout another user owns."""
    try:
        return subprocess.run(["git", "-c", "safe.directory=*", "-C", str(repo), *args], input=stdin, capture_output=True,
                              check=True).stdout
    except (OSError, subprocess.CalledProcessError) as e:
        detail = e.stderr.decode(errors="replace").strip() if isinstance(e, subprocess.CalledProcessError) and e.stderr else str(e)
        refuse(f"git {args[0]} failed in {repo} ({detail})")


def git_files(repo: Path, roots: list[str]) -> list[tuple[str, bool, bytes]]:
    """Tracked files only: an untracked log or scratch file would reach every sandbox, where cap-eval's token can read the volume, so a
    new task is committed before it deploys. The mode is the index's: with core.fileMode=false the filesystem's can be wrong while git
    status is clean."""
    modes: dict[str, str] = {}
    for record in git(repo, "ls-files", "-s", "-z", "--cached", "--", *roots).split(b"\0"):
        if record:
            meta, _, raw = record.partition(b"\t")
            mode, _, stage = meta.decode().split(" ")
            path = checked_path(raw, "git ls-files")
            if stage != "0":
                refuse(f"{path} has an unresolved merge conflict in {repo}")
            modes[path] = mode
    root = repo.resolve()
    files = []
    for path in sorted(modes):
        if wanted(path, roots):
            is_executable = executable_bit(modes[path], path)
            src = repo / path
            if not src.is_file():  # tracked, and deleted from this working tree: not shipped, as before
                continue
            if not src.resolve().is_relative_to(root):
                refuse(f"{path} leads outside the checkout, to {src.resolve()}")
            files.append((path, is_executable, src.read_bytes()))
    return files


def manifest_files(repo: Path, roots: list[str]) -> list[tuple[str, bool, bytes]]:
    """Every line is checked before any file is read (a symlink or submodule line anywhere refuses the build; the writer never writes
    one); then each shipped file must be a regular file inside the release that matches its SHA-256. An unlisted file isn't shipped."""
    raw = (repo / MANIFEST).read_bytes()
    try:
        text = raw.decode()
    except UnicodeDecodeError:
        refuse(f"{repo / MANIFEST} isn't UTF-8")
    if text and not text.endswith("\n"):
        refuse(f"{repo / MANIFEST} doesn't end with a newline (cut short?)")
    listed, previous = [], ""
    for number, line in enumerate(text.split("\n")[:-1], 1):  # "\n" only: splitlines() also splits on \x0c, U+0085 and others
        where = f"{MANIFEST} line {number}"
        fields = line.split(" ", 2)
        if len(fields) != 3:
            refuse(f"{where} isn't '<mode> <sha256> <path>'")
        mode, digest, path = fields
        path = checked_path(path.encode(), where)
        is_executable = executable_bit(mode, f"{where} ({path})")
        if not SHA256.fullmatch(digest):
            refuse(f"{where} ({path}): {digest!r} isn't a lowercase hex SHA-256")
        if path.startswith("/") or any(part in ("", ".", "..") for part in path.split("/")):
            refuse(f"{where}: {path!r} isn't a plain path inside the release (absolute, or an empty, '.' or '..' part)")
        if path <= previous:
            refuse(f"{where}: {path} is out of order or repeated (MANIFEST is sorted by path, one line per file)")
        previous = path
        if wanted(path, roots):
            listed.append((path, is_executable, digest))
    root = repo.resolve()
    files = []
    for path, is_executable, digest in listed:
        src = repo / path
        try:
            real = src.resolve(strict=True)
        except (OSError, RuntimeError):
            refuse(f"{path}: MANIFEST lists it, and the release doesn't have it")
        if not real.is_relative_to(root):
            refuse(f"{path} leads outside the release, to {real}")
        if src.is_symlink() or not real.is_file():
            refuse(f"{path} isn't a regular file")
        data = real.read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            refuse(f"{path} doesn't match MANIFEST's SHA-256: the file changed after the release was made")
        files.append((path, is_executable, data))
    return files


def repo_files(repo: Path, roots: list[str]) -> list[tuple[str, bool, bytes]]:
    """A release never calls git, so a repository around it can't change what it ships."""
    if (repo / ".git").exists():
        return git_files(repo, roots)
    if (repo / MANIFEST).is_file():
        return manifest_files(repo, roots)
    refuse(f"{repo} has neither .git (a checkout: the files git tracks) nor {MANIFEST} (a release: the files it lists)")


def write_manifest(repo: Path, out: Path, commit: str) -> tuple[str, int]:
    """Every file the commit tracks (the release carries more than the wheel; the roots apply when it's built), from the commit's objects
    only: no uncommitted or skip-worktree edit reaches it, and `git archive <sha>` ships exactly what it lists. Returns the full SHA, the
    one to archive, and the file count."""
    if commit.startswith("-"):
        refuse(f"--commit {commit!r} isn't a revision")
    sha = git(repo, "rev-parse", "--verify", f"{commit}^{{commit}}").decode().strip()
    entries = []
    for record in git(repo, "ls-tree", "-r", "-z", "--full-tree", sha).split(b"\0"):
        if record:
            meta, _, raw = record.partition(b"\t")
            mode, _, oid = meta.decode().split(" ")
            path = checked_path(raw, sha)
            executable_bit(mode, f"{path} in {sha}")
            if path == MANIFEST:
                refuse(f"{sha} tracks a root {MANIFEST}, which a release writes: rename it")
            entries.append((path, mode, oid))
    entries.sort()
    blobs = git(repo, "cat-file", "--batch", stdin="".join(f"{oid}\n" for _, _, oid in entries).encode())
    lines, pos = [], 0
    for path, mode, oid in entries:
        header_end = blobs.index(b"\n", pos)
        header = blobs[pos:header_end].decode().split(" ")
        if len(header) != 3 or header[0] != oid or header[1] != "blob":
            refuse(f"git cat-file can't read {path} ({oid}): {' '.join(header)}")
        start, size = header_end + 1, int(header[2])
        data = blobs[start:start + size]
        pos = start + size + 1
        lines.append(f"{mode} {hashlib.sha256(data).hexdigest()} {path}\n")
    out.write_bytes("".join(lines).encode())
    return sha, len(lines)


def entry(name: str, data: bytes, executable: bool = False) -> tuple[zipfile.ZipInfo, bytes]:
    info = zipfile.ZipInfo(name, FIXED_TIME)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = (0o100755 if executable else 0o100644) << 16
    return info, data


def record_line(name: str, data: bytes) -> str:
    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
    return f"{name},sha256={digest},{len(data)}"


def build(repo: Path, out: Path, kit_tests: bool) -> Path:
    shipped = repo_files(repo, ROOTS + (KIT_TEST_ROOTS if kit_tests else []))
    init = next((data for p, _, data in shipped if p == f"evals/harbor/{NAME}/__init__.py"), None)
    if init is None:
        refuse(f"{repo} has no evals/harbor/{NAME}/__init__.py: run from the kit's repository or a release of it")
    # The version hashes what the wheel holds (each file's path, mode and uncompressed bytes), not the compressed archive: another
    # zlib build may compress the same files differently, and the name must depend on the commit alone (evals-adjust.md compares it).
    content = hashlib.sha256()
    tree = io.BytesIO()
    with zipfile.ZipFile(tree, "w") as z:
        for p, is_executable, data in shipped:
            info, data = entry(p, data, executable=is_executable)
            z.writestr(info, data, compresslevel=9)
            content.update(p.encode() + b"\0" + (b"x" if is_executable else b"-") + hashlib.sha256(data).digest())
    content.update(f"{NAME}/__init__.py".encode() + b"\0-" + hashlib.sha256(init).digest())
    files = [entry(f"{NAME}/__init__.py", init), entry(f"{NAME}/tree.zip", tree.getvalue())]
    version = f"{BASE_VERSION}+{content.hexdigest()[:12]}"
    dist_info = f"{NAME}-{version}.dist-info"
    meta = [
        entry(f"{dist_info}/METADATA", (f"Metadata-Version: 2.1\nName: {NAME}\nVersion: {version}\n"
                                        "Summary: The coding-agent platform kit's eval Jobs, their code and the files they read\n"
                                        "Requires-Python: >=3.9\n").encode()),
        entry(f"{dist_info}/WHEEL", b"Wheel-Version: 1.0\nGenerator: evals/harbor/build_wheel.py\nRoot-Is-Purelib: true\n"
                                    b"Tag: py3-none-any\n"),
    ]
    record = "\n".join([record_line(i.filename, d) for i, d in files + meta] + [f"{dist_info}/RECORD,,"]) + "\n"
    meta.append(entry(f"{dist_info}/RECORD", record.encode()))

    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob(f"{NAME}-*.whl"):
        old.unlink()
    wheel = out / f"{NAME}-{version}-py3-none-any.whl"
    with zipfile.ZipFile(wheel, "w") as z:
        for info, data in files + meta:
            z.writestr(info, data, compresslevel=9)
    print(f"{wheel} ({len(shipped)} repository files{', with the kit tests' if kit_tests else ''})")
    return wheel


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--out", help="Directory for the wheel; older cap_kit_evals wheels there are removed")
    p.add_argument("--kit-tests", action="store_true", help="Add evals/kit-tests (the dev target)")
    p.add_argument("--repo", default=str(Path(__file__).resolve().parents[2]),
                   help="The kit repository's root, a checkout or a release (default: this file's)")
    p.add_argument("--write-manifest", metavar="FILE", help=f"Instead of building, write a release's {MANIFEST} for --commit")
    p.add_argument("--commit", help="The commit --write-manifest describes (default HEAD)")
    a = p.parse_args()
    repo = Path(a.repo).resolve()
    if a.commit and not a.write_manifest:
        p.error("--commit goes with --write-manifest; a build reads the checkout or release it's given")
    if a.write_manifest:
        sha, count = write_manifest(repo, Path(a.write_manifest), a.commit or "HEAD")
        print(f"{a.write_manifest}: {count} files of {sha}")
    elif a.out:
        build(repo, Path(a.out).resolve(), a.kit_tests)
    else:
        p.error("give --out (build the wheel) or --write-manifest (write a release's file list)")


if __name__ == "__main__":
    main()
