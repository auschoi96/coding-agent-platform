"""Tests for cap-deploy (ops/), the kit-operations custom-code exception's condition: it is tested. Run from the repository root:
`python -m pytest tests/ops`. Python 3.12 and git; the bundle-values test also needs terraform on PATH.

cap_kit_ops is imported the way the Job gets it: a release is written from a commit of this tree, the wheel is built from that
release (ops/build_ops_wheel.py), and the tests import from the unpacked wheel, so the verifier they run is the package's own copy."""

import hashlib
import importlib.util
import io
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
OPS = REPO / "ops"
OPS_FIXTURES = Path(__file__).resolve().parent / "fixtures"
HARBOR_FIXTURES = REPO / "tests/harbor/fixtures"
_spec = importlib.util.spec_from_file_location("build_ops_wheel", OPS / "build_ops_wheel.py")
build_ops_wheel = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(build_ops_wheel)

# A commit never runs the developer's hooks or signing, whatever their global git config says.
GIT = ["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid"]


def git(repo, *args) -> str:
    return subprocess.run([*GIT, "-C", str(repo), *args], check=True, capture_output=True, text=True).stdout


def commit_of_this_tree(dest: Path, edit=None) -> Path:
    """A commit of this working tree's files (tracked, plus ops/ before it's committed), in a new repository at dest."""
    names = git(REPO, "ls-files", "-z", "--cached").split("\0") + git(REPO, "ls-files", "-z", "--others", "--exclude-standard", "ops").split("\0")
    for name in filter(None, names):
        src = REPO / name
        if src.is_file() and not src.is_symlink():
            (dest / name).parent.mkdir(parents=True, exist_ok=True)
            (dest / name).write_bytes(src.read_bytes())
            (dest / name).chmod(src.stat().st_mode & 0o777)
    if edit:
        edit(dest)
    subprocess.run(["git", "init", "-q", str(dest)], check=True)
    git(dest, "add", "-A", "-f")
    git(dest, "commit", "-qm", "tree")
    return dest


def release_of(repo: Path, folder: Path) -> dict:
    bw = build_ops_wheel.build_wheel
    archive = folder / "cap-kit.zip"
    commit, anchor, _ = bw.write_release(repo, archive, "HEAD")
    unpacked = folder / "release"
    bw.unpack_release(archive, unpacked)
    bw.verify_release(unpacked, anchor)
    return {"zip": archive, "anchor": anchor, "commit": commit, "release": unpacked}


@pytest.fixture(scope="session")
def kit(tmp_path_factory) -> dict:
    """A release of this tree, the cap_kit_ops wheel built from it, and the package imported from the unpacked wheel."""
    tmp = tmp_path_factory.mktemp("kit")
    made = release_of(commit_of_this_tree(tmp / "repo"), tmp)
    wheel = build_ops_wheel.build(made["release"], tmp / "dist")
    site = tmp / "site"
    with zipfile.ZipFile(wheel) as z:
        z.extractall(site)
    sys.path.insert(0, str(site))
    import cap_kit_ops.deploy as deploy

    return {**made, "wheel": wheel, "site": site, "deploy": deploy}


@pytest.fixture
def tools():
    """cap-deploy's pinned CLI and Terraform as test_deploy's fakes download them: stand-in zips and their pins."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("databricks", b"#!/bin/sh\n")
        z.writestr("terraform", b"#!/bin/sh\n")
    data = buf.getvalue()
    pins = {name: {"version": "0", "url": f"https://example.invalid/{name}.zip", "sha256": hashlib.sha256(data).hexdigest()}
            for name in ("databricks", "terraform")}
    return pins, lambda url: data
