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
has no .git, ships what its MANIFEST lists, hash-checked, with MANIFEST's modes. A release of a commit builds the same wheel as a
clean checkout of it. A release folder cap-deploy has applied a change set to (PR-10c) also has INPUTS beside MANIFEST: the
environment's inputs, in MANIFEST's format. Its files under the roots ship too, each hash-checked, only at an input path
(input_root) and never a release file's, so the release plus its inputs builds the same wheel as a checkout with them committed.

A release zip omits developer suites in tests/, engineering records in docs/evidence/ and, unless --kit-tests is requested,
the development benchmarks in evals/kit-tests/. It adds COMMIT (the full SHA) and MANIFEST (one "<git mode> <sha256> <path>" line
per file, COMMIT included). MANIFEST's SHA-256, published beside the zip, is its only anchor: --verify-release checks it first, then
everything else. Run the check from trusted code (the reviewed checkout that built the release, or cap-deploy's installed copy),
never from the build_wheel.py inside the release being checked.

The default release builds the entire admin app. For a fresh API-only installation, --studio-only selects the commit's server
package and lockfile and omits the web client. The two releases have distinct anchors but the same resources and eval wheel.
Keep the selected release variant on upgrades. A change of variant requires explicitly choosing a different release anchor.

    python3 evals/harbor/build_wheel.py --out bundles/evals/dist [--kit-tests]
    python3 evals/harbor/build_wheel.py --write-release <zip> [--commit <rev>] [--kit-tests] [--studio-only]
    python3 evals/harbor/build_wheel.py --verify-release <zip or folder> --expect <sha256> [--into <new folder>]
"""

import argparse
import base64
import fnmatch
import hashlib
import io
import os
import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import NoReturn

NAME = "cap_kit_evals"
BASE_VERSION = "0.1.0"
ROOTS = ["evals/harbor", "config", "bundles/core/resources", "skills"]
KIT_TEST_ROOTS = ["evals/kit-tests"]
# Root-relative only. In particular, the tests/ below real benchmark tasks are runtime graders.
DEVELOPER_DIRS = ("tests/", "docs/evidence/")
ADMIN_APP = "bundles/admin/app/"
STUDIO_PACKAGE = ADMIN_APP + "studio-only/"
STUDIO_PACKAGE_FILES = ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json")
STUDIO_BUILD_FILES = ("tsconfig.server.json", "tsconfig.shared.json", "tsdown.server.config.ts")
SKIP_PARTS = {"__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache", "dist", ".DS_Store"}
# Terraform's and the bundles' input file: workspace IDs, client IDs and people's emails. No eval task reads it, and cap-eval and every
# trial Sandbox can read the wheel, so it stays out.
SKIP_PATTERNS = ["config/*/kit.yaml"]
FIXED_TIME = (1980, 1, 1, 0, 0, 0)
# A release's file list, at its root: one "<git mode> <sha256> <path>" line per file the commit tracks, sorted by path. It doesn't list
# itself.
MANIFEST = "MANIFEST"
# Beside MANIFEST in a release, listed in it: the commit the release was made from (the full SHA and a newline).
COMMIT = "COMMIT"
# A change set's applied inputs (PR-10c), written by cap-deploy beside MANIFEST once apply_change has checked they give the change's
# tree digest: the whole inputs tree (ops/cap_kit_ops/changes.py manifest()). input_root is changes.root_of's copy (tests/ops keeps
# them equal): a listed file outside it, say evals/harbor/cap_harbor/x.py, would run as cap-eval from the wheel.
INPUTS_FILE = "INPUTS"
INPUT_REQUIRED = ("kit.yaml", "coding-agent-config.json", "kill-switch.json", "client.json")  # changes.REQUIRED, kept equal by tests/ops
INPUT_SEGMENT = re.compile(r"[A-Za-z0-9._@+-]+")
INPUT_NAME = re.compile(r"[a-z0-9][a-z0-9._-]*")
INPUT_SKILL_VERSION = re.compile(r"v[0-9]+")
INPUT_ENVS = re.compile(
    r"accepted[.]yaml|prices[.]yaml"
    r"|suites/[a-z0-9][a-z0-9_-]*([.]profile)?[.]yaml"
    r"|proofs/[a-z0-9][a-z0-9_-]*/[a-z0-9][a-z0-9_-]*[.]json"
    r"|images/[a-z0-9][a-z0-9_-]*[.]yaml"
)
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


def read_manifest(repo: Path, name: str = MANIFEST) -> list[tuple[str, bool, str]]:
    """Every MANIFEST line (or INPUTS_FILE's, in its format), checked before any listed file is read: (path, executable, sha256). A
    symlink or submodule line anywhere refuses it; the writer never writes one."""
    raw = (repo / name).read_bytes()
    try:
        text = raw.decode()
    except UnicodeDecodeError:
        refuse(f"{repo / name} isn't UTF-8")
    if text and not text.endswith("\n"):
        refuse(f"{repo / name} doesn't end with a newline (cut short?)")
    listed, previous = [], ""
    for number, line in enumerate(text.split("\n")[:-1], 1):  # "\n" only: splitlines() also splits on \x0c, U+0085 and others
        where = f"{name} line {number}"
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
            refuse(f"{where}: {path} is out of order or repeated ({name} is sorted by path, one line per file)")
        previous = path
        listed.append((path, is_executable, digest))
    return listed


def checked_file(repo: Path, root: Path, path: str, digest: str, name: str = MANIFEST) -> bytes:
    """A listed file's bytes, if it is a regular file inside the release (root, resolved) that matches its SHA-256."""
    src = repo / path
    try:
        real = src.resolve(strict=True)
    except (OSError, RuntimeError):
        refuse(f"{path}: {name} lists it, and the release doesn't have it")
    if not real.is_relative_to(root):
        refuse(f"{path} leads outside the release, to {real}")
    if src.is_symlink() or not real.is_file():
        refuse(f"{path} isn't a regular file")
    data = real.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        refuse(f"{path} doesn't match {name}'s SHA-256: the file changed after it was listed")
    return data


def input_root(path: str, env: str) -> str | None:
    """Which input root a path is under (config, envs, tasks or skills) for environment env, or None: ops/cap_kit_ops/changes.py
    root_of's rules, copied here because this file is standard library only, and kept equal by tests/ops."""
    parts = path.split("/")
    if path.startswith("/") or any(not INPUT_SEGMENT.fullmatch(p) or p in (".", "..") or p.startswith("-") or p.lower() == ".git"
                                   for p in parts):
        return None
    if parts[:2] == ["config", env] and len(parts) == 3 and parts[2] in INPUT_REQUIRED:
        return "config"
    if parts[:4] == ["evals", "harbor", "envs", env] and INPUT_ENVS.fullmatch("/".join(parts[4:])):
        return "envs"
    if parts[:3] == ["evals", "harbor", "tasks"] and len(parts) >= 5 and INPUT_NAME.fullmatch(parts[3]):
        return "tasks"
    if parts[0] == "skills" and len(parts) >= 4 and INPUT_NAME.fullmatch(parts[1]) and INPUT_SKILL_VERSION.fullmatch(parts[2]):
        return "skills"
    if env and env != "dev" and INPUT_NAME.fullmatch(env) and parts == ["bundles", "core", "resources", f"model_services_{env}.yml"]:
        return "bundles"
    return None


def input_files(repo: Path, root: Path, roots: list[str], released: set[str]) -> list[tuple[str, bool, bytes]]:
    """INPUTS_FILE's files under the roots, each checked: one environment's, the four config inputs among them, every one at an input
    path and none a file the release lists. Without the file, none."""
    if not (repo / INPUTS_FILE).exists() and not (repo / INPUTS_FILE).is_symlink():
        return []
    if (repo / INPUTS_FILE).is_symlink() or not (repo / INPUTS_FILE).is_file():
        refuse(f"{repo / INPUTS_FILE} isn't a regular file")
    listed = read_manifest(repo, INPUTS_FILE)
    envs = {path.split("/")[1] for path, _, _ in listed if path.startswith("config/") and path.count("/") == 2}
    if len(envs) != 1:
        refuse(f"{INPUTS_FILE} holds {len(envs)} environments' config/<env>/: an install's inputs are one environment's")
    env = envs.pop()
    if missing := [n for n in INPUT_REQUIRED if f"config/{env}/{n}" not in {path for path, _, _ in listed}]:
        refuse(f"{INPUTS_FILE} lacks config/{env}/{', '.join(missing)}: an environment's inputs hold all four")
    out = []
    for path, is_executable, digest in listed:
        if input_root(path, env) is None:
            refuse(f"{INPUTS_FILE}: {path} isn't an input path for {env} (config/{env}/, evals/harbor/envs/{env}/, "
                   "evals/harbor/tasks/<repo>/ or skills/<name>/v<N>/)")
        if path in released:
            refuse(f"{INPUTS_FILE}: {path} is a release file, which an input never replaces")
        data = checked_file(repo, root, path, digest, INPUTS_FILE)
        if wanted(path, roots):
            out.append((path, is_executable, data))
    return out


def manifest_files(repo: Path, roots: list[str]) -> list[tuple[str, bool, bytes]]:
    """A release's files under the roots, each checked, and its applied inputs' (input_files). A file neither lists isn't shipped."""
    root = repo.resolve()
    listed = read_manifest(repo)
    files = [(path, is_executable, checked_file(repo, root, path, digest)) for path, is_executable, digest in listed if wanted(path, roots)]
    return sorted(files + input_files(repo, root, roots, {path for path, _, _ in listed}))


def verify_release(repo: Path, expect: str) -> tuple[str, int]:
    """Check a whole release against its published anchor, the SHA-256 of its MANIFEST, before any of it is trusted: the anchor first,
    then every line, every listed file, nothing unlisted (only MANIFEST itself), and COMMIT. Returns the commit and the file count.

    Run it from trusted code (the checkout that built the release, or cap-deploy's own installed copy), never from the build_wheel.py
    inside the tree being checked: a tampered copy could report anything."""
    if not SHA256.fullmatch(expect):
        refuse(f"--expect {expect!r} isn't a lowercase hex SHA-256 (the release's published MANIFEST.sha256)")
    manifest = repo / MANIFEST
    if not manifest.is_file() or manifest.is_symlink():
        refuse(f"{manifest} isn't a regular file")
    if hashlib.sha256(manifest.read_bytes()).hexdigest() != expect:
        refuse(f"{manifest}'s SHA-256 isn't the release's published {expect}: not this release, or changed")
    listed = read_manifest(repo)
    root = repo.resolve()
    data = {path: checked_file(repo, root, path, digest) for path, _, digest in listed}
    known = set(data) | {MANIFEST}
    parents = {"/".join(p.split("/")[:i]) for p in known for i in range(1, p.count("/") + 1)}
    def unreadable(error: OSError):
        refuse(f"can't read {error.filename} ({error.strerror}): every folder of a release must be readable to check it")

    # followlinks=False: a symlinked folder is listed in dirs and refused below. A folder the walk can't list would otherwise be
    # skipped silently, with whatever it holds unchecked.
    for top, dirs, files in os.walk(repo, onerror=unreadable):
        rel = Path(top).relative_to(repo).as_posix()
        for name in dirs + files:
            path = name if rel == "." else f"{rel}/{name}"
            node = Path(top) / name
            if node.is_symlink():
                refuse(f"{path} is a symlink, which no release carries")
            if name in dirs and path not in parents:
                refuse(f"{path}/ holds no file MANIFEST lists")
            if name in files and path not in known:
                refuse(f"{path} isn't in MANIFEST: a release holds only what its MANIFEST lists")
    if COMMIT not in data:
        refuse(f"{MANIFEST} doesn't list {COMMIT}: not a release")
    commit = data[COMMIT].decode(errors="replace")
    if not re.fullmatch(r"[0-9a-f]{40}\n", commit):
        refuse(f"{COMMIT} isn't a full commit SHA and a newline")
    return commit.strip(), len(listed)


def repo_files(repo: Path, roots: list[str]) -> list[tuple[str, bool, bytes]]:
    """A release never calls git, so a repository around it can't change what it ships."""
    if (repo / ".git").exists():
        return git_files(repo, roots)
    if (repo / MANIFEST).is_file():
        return manifest_files(repo, roots)
    refuse(f"{repo} has neither .git (a checkout: the files git tracks) nor {MANIFEST} (a release: the files it lists)")


def app_release_path(path: str, studio_only: bool) -> str | None:
    """Select the admin app at release time. Use only committed blobs, including the standalone package's frozen dependency graph."""
    if path.startswith(STUDIO_PACKAGE):
        name = path.removeprefix(STUDIO_PACKAGE)
        return ADMIN_APP + name if studio_only and name in STUDIO_PACKAGE_FILES else None
    if not studio_only or not path.startswith(ADMIN_APP):
        return path
    name = path.removeprefix(ADMIN_APP)
    # Keep server code, skills, verifier assets, shared contracts and SQL. AppKit's generated React types belong to the client.
    if name.startswith("shared/appkit-types/"):
        return None
    if name in STUDIO_BUILD_FILES or name.startswith(("server/", "shared/", "config/")):
        return path
    return None


def release_files(repo: Path, commit: str, *, kit_tests: bool = False,
                  studio_only: bool = False) -> tuple[str, list[tuple[str, str, bytes]], bytes]:
    """A release of one commit, from the commit's objects only (no uncommitted or skip-worktree edit reaches it): its full SHA, its
    files sorted by path as (path, git mode, bytes), including COMMIT, and MANIFEST's bytes, which list them all.
    The commit, app variant and choice of development benchmarks determine the manifest. Validate paths and modes even on omitted files."""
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
            if path in (MANIFEST, COMMIT, INPUTS_FILE):
                refuse(f"{sha} tracks a root {path}, which a release or cap-deploy writes: rename it")
            if path.startswith(DEVELOPER_DIRS) or (not kit_tests and path.startswith("evals/kit-tests/")):
                continue
            target = app_release_path(path, studio_only)
            if target is not None:
                entries.append((target, mode, oid))
    paths = {path for path, _, _ in entries}
    if studio_only:
        required = (*STUDIO_PACKAGE_FILES, *STUDIO_BUILD_FILES, "server/server.ts", "server/build-guard.ts")
        if missing := [name for name in required if ADMIN_APP + name not in paths]:
            refuse(f"--studio-only requires a commit with the standalone app package and server ({sha} lacks {', '.join(missing)})")
    elif ADMIN_APP + "package.json" in paths and ADMIN_APP + "client/index.html" not in paths:
        refuse(f"{sha} lacks {ADMIN_APP}client/index.html required for the full app")
    blobs = git(repo, "cat-file", "--batch", stdin="".join(f"{oid}\n" for _, _, oid in entries).encode())
    files, pos = [], 0
    for path, mode, oid in entries:
        header_end = blobs.index(b"\n", pos)
        header = blobs[pos:header_end].decode().split(" ")
        if len(header) != 3 or header[0] != oid or header[1] != "blob":
            refuse(f"git cat-file can't read {path} ({oid}): {' '.join(header)}")
        start, size = header_end + 1, int(header[2])
        files.append((path, mode, blobs[start:start + size]))
        pos = start + size + 1
    files = sorted(files + [(COMMIT, "100644", f"{sha}\n".encode())])
    manifest = "".join(f"{mode} {hashlib.sha256(data).hexdigest()} {path}\n" for path, mode, data in files).encode()
    return sha, files, manifest


def write_release(repo: Path, out: Path, commit: str, *, kit_tests: bool = False, studio_only: bool = False) -> tuple[str, str, int]:
    """The release zip at <out>: the commit's files, COMMIT and MANIFEST at its root, sorted, with fixed times (so the same commit and
    zlib give the same bytes) and no folder entries; and <out without .zip>.manifest.sha256 beside it, the anchor to publish
    ("<sha256>  MANIFEST", which `sha256sum -c` reads in an unpacked release). Returns the commit, MANIFEST's SHA-256 and the count."""
    sha, files, manifest = release_files(repo, commit, kit_tests=kit_tests, studio_only=studio_only)
    with zipfile.ZipFile(out, "w") as z:
        for path, mode, data in sorted(files + [(MANIFEST, "100644", manifest)]):
            info, data = entry(path, data, executable=MODES[mode])
            z.writestr(info, data, compresslevel=9)
    anchor = hashlib.sha256(manifest).hexdigest()
    out.with_name(out.name.removesuffix(".zip") + ".manifest.sha256").write_text(f"{anchor}  {MANIFEST}\n")
    return sha, anchor, len(files)


def unpack_release(archive: Path, dest: Path) -> None:
    """Unpack a release zip into a new folder, after checking every name: zipfile's extractall quietly rewrites unsafe names, so the
    check runs on the archive's own list. Then verify_release() checks what landed."""
    if dest.exists():
        refuse(f"{dest} exists: a release unpacks into a new folder")
    with zipfile.ZipFile(archive) as z:
        files, folders = set(), set()
        for info in z.infolist():
            name = info.orig_filename  # the name as stored: zipfile's filename stops at a NUL
            plain = name[:-1] if name.endswith("/") else name
            checked_path(plain.encode(errors="surrogateescape"), str(archive))
            if plain.startswith("/") or "\\" in plain or any(part in ("", ".", "..") for part in plain.split("/")):
                refuse(f"{archive}: {name!r} isn't a plain path inside the release")
            if plain in files or plain in folders:
                refuse(f"{archive} holds {plain} twice (as a file or a folder)")
            (folders if name.endswith("/") else files).add(plain)
            folders.update("/".join(plain.split("/")[:i]) for i in range(1, plain.count("/") + 1))
        if files & folders:
            refuse(f"{archive} holds {sorted(files & folders)[0]} as both a file and a folder")
        dest.mkdir(parents=True)
        z.extractall(dest)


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
    if kit_tests and not any(path.startswith("evals/kit-tests/") for path, _, _ in shipped):
        refuse("--kit-tests requires the development benchmarks. Use a checkout or a release built with --kit-tests.")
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
    p.add_argument("--kit-tests", action="store_true", help="Include development benchmarks in a wheel or release")
    p.add_argument("--studio-only", action="store_true",
                   help="With --write-release, package the API without the web client for a fresh installation or matching upgrade")
    p.add_argument("--repo", default=str(Path(__file__).resolve().parents[2]),
                   help="The kit repository's root, a checkout or a release (default: this file's)")
    p.add_argument("--write-release", metavar="ZIP", help="Instead of building, write the release zip of --commit and its anchor file")
    p.add_argument("--commit", help="The commit --write-release packs (default HEAD)")
    p.add_argument("--verify-release", metavar="PATH", help="Instead of building, check a release zip (or an unpacked one) against --expect")
    p.add_argument("--expect", help="The release's published SHA-256 of its MANIFEST")
    p.add_argument("--into", help="With a zip: unpack it into this new folder (default: a temporary one)")
    a = p.parse_args()
    repo = Path(a.repo).resolve()
    if a.studio_only and (not a.write_release or a.verify_release or a.out):
        p.error("--studio-only goes with --write-release only")
    if a.commit and not a.write_release:
        p.error("--commit goes with --write-release; a build reads the checkout or release it's given")
    if bool(a.verify_release) != bool(a.expect) or (a.into and not a.verify_release):
        p.error("--verify-release takes --expect (and, for a zip, optionally --into)")
    if a.write_release:
        sha, anchor, count = write_release(repo, Path(a.write_release).resolve(), a.commit or "HEAD",
                                           kit_tests=a.kit_tests, studio_only=a.studio_only)
        variant = " (Studio API only)" if a.studio_only else ""
        print(f"{a.write_release}{variant}: {count} files of {sha}; MANIFEST SHA-256 {anchor}")
    elif a.verify_release:
        target = Path(a.verify_release).resolve()
        if target.is_dir():
            sha, count = verify_release(target, a.expect)
        else:
            with tempfile.TemporaryDirectory() as tmp:
                dest = Path(a.into).resolve() if a.into else Path(tmp) / "release"
                unpack_release(target, dest)
                sha, count = verify_release(dest, a.expect)
        print(f"release {a.expect} = commit {sha}, {count} files")
    elif a.out:
        build(repo, Path(a.out).resolve(), a.kit_tests)
    else:
        p.error("give --out (build the wheel), --write-release or --verify-release")


if __name__ == "__main__":
    main()
