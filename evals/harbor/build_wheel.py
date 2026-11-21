"""Build the eval Jobs' wheel, cap_kit_evals, with the standard library only (Python 3.9 or later; no pip, build or uv).

bundles/evals runs this as its artifact's build command on the deploying machine and uploads the wheel to the evals_code volume
(workspace.artifact_path); every eval task installs it and runs its script from the installed copy (cap_kit_evals.run), so no task
reads /Workspace at run time (docs/evidence/m15-evals-from-volume.md).

The wheel holds cap_kit_evals/__init__.py and cap_kit_evals/tree.zip: every file of these repository folders that git doesn't ignore
(tracked, or untracked and not ignored, as a bundle sync picks them), with its repository path and mode: evals/harbor, config,
bundles/core/resources and skills. Not config/<env>/kit.yaml, which holds identities and emails and which no eval task reads. Not
policies/claude: trials read the Claude Code drop-ins from the clients volume Terraform publishes. They're zipped inside the wheel because pip byte-compiles every .py file a wheel installs,
which would add __pycache__ folders to the eval tasks' own files; cap_kit_evals.run unpacks the archive at the task's start. --kit-tests adds evals/kit-tests, the kit's own test tasks (the dev target
only). The version is 0.1.0 plus a hash of the contents, so the same files give the same wheel byte for byte, and a change
gives a new file name, which serverless installs fresh.

    python3 evals/harbor/build_wheel.py --out bundles/evals/dist [--kit-tests]
"""

import argparse
import base64
import fnmatch
import hashlib
import io
import os
import subprocess
import sys
import zipfile
from pathlib import Path

NAME = "cap_kit_evals"
BASE_VERSION = "0.1.0"
ROOTS = ["evals/harbor", "config", "bundles/core/resources", "skills"]
KIT_TEST_ROOTS = ["evals/kit-tests"]
SKIP_PARTS = {"__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache", "dist", ".DS_Store"}
# Terraform's and the bundles' input file: workspace IDs, client IDs and people's emails. No eval task reads it, and cap-eval and every
# trial Sandbox can read the wheel, so it stays out.
SKIP_PATTERNS = ["config/*/kit.yaml"]
FIXED_TIME = (1980, 1, 1, 0, 0, 0)


def repo_files(repo: Path, roots: list[str]) -> list[str]:
    """Repository-relative paths under the roots that git tracks, read from the working tree. Untracked files never ship (a local log or
    an admin's scratch file would reach every sandbox, where cap-eval's token can read the volume), so a new task is committed before it
    deploys. Without git this fails instead of walking the folders, which would pick up ignored files (.env, *.tfvars, run output).
    safe.directory on the command line lets a CI container read a checkout another user owns."""
    try:
        out = subprocess.run(["git", "-c", "safe.directory=*", "-C", str(repo), "ls-files", "-z", "--cached", "--", *roots],
                             capture_output=True, check=True).stdout
    except (OSError, subprocess.CalledProcessError) as e:
        detail = e.stderr.decode(errors="replace").strip() if isinstance(e, subprocess.CalledProcessError) and e.stderr else str(e)
        sys.exit(f"build_wheel: git can't list the repository's files ({detail}); the eval wheel is built from tracked files only")
    paths = sorted({p for p in out.decode().split("\0") if p})
    return [p for p in paths if (repo / p).is_file() and not SKIP_PARTS & set(Path(p).parts) and not p.endswith(".pyc")
            and not any(fnmatch.fnmatchcase(p, pattern) for pattern in SKIP_PATTERNS)]


def entry(name: str, data: bytes, executable: bool = False) -> tuple[zipfile.ZipInfo, bytes]:
    info = zipfile.ZipInfo(name, FIXED_TIME)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = (0o100755 if executable else 0o100644) << 16
    return info, data


def record_line(name: str, data: bytes) -> str:
    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
    return f"{name},sha256={digest},{len(data)}"


def build(repo: Path, out: Path, kit_tests: bool) -> Path:
    paths = repo_files(repo, ROOTS + (KIT_TEST_ROOTS if kit_tests else []))
    if not any(p.startswith("evals/harbor/") for p in paths):
        sys.exit(f"no files under {repo / 'evals/harbor'}: run from the kit's repository")
    # The version hashes what the wheel holds (each file's path, mode and uncompressed bytes), not the compressed archive: another
    # zlib build may compress the same files differently, and the name must depend on the commit alone (evals-adjust.md compares it).
    content = hashlib.sha256()
    tree = io.BytesIO()
    with zipfile.ZipFile(tree, "w") as z:
        for p in paths:
            src = repo / p
            executable = os.access(src, os.X_OK)
            info, data = entry(p, src.read_bytes(), executable=executable)
            z.writestr(info, data, compresslevel=9)
            content.update(p.encode() + b"\0" + (b"x" if executable else b"-") + hashlib.sha256(data).digest())
    package = repo / "evals/harbor" / NAME / "__init__.py"
    init = package.read_bytes()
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
    print(f"{wheel} ({len(paths)} repository files{', with the kit tests' if kit_tests else ''})")
    return wheel


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--out", required=True, help="Directory for the wheel; older cap_kit_evals wheels there are removed")
    p.add_argument("--kit-tests", action="store_true", help="Add evals/kit-tests (the dev target)")
    p.add_argument("--repo", default=str(Path(__file__).resolve().parents[2]), help="The kit repository's root (default: this file's)")
    a = p.parse_args()
    build(Path(a.repo).resolve(), Path(a.out).resolve(), a.kit_tests)


if __name__ == "__main__":
    main()
