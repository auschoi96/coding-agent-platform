"""Entry point of the eval Jobs' wheel (bundles/evals: python_wheel_task, package_name cap_kit_evals, entry_point run).

The wheel (evals/harbor/build_wheel.py) carries the repository files the Jobs read as tree.zip, with their repository paths, and
serverless installs it from the evals_code volume. run() unpacks it on the task's local disk, so no task reads /Workspace at run time: on
a new workspace, serverless reads of /Workspace files can fail with Errno 5 for hours (docs/evidence/m15-evals-from-volume.md). The files
travel zipped because pip byte-compiles every .py file a wheel installs, which would add __pycache__ folders to the eval tasks' files.

The first parameter is a script's path inside the tree (evals/harbor/harbor_job.py). An argument that is @kit, or starts with @kit/,
becomes the unpacked tree's path, so the Jobs pass @kit/evals/harbor where they passed the bundle's file path before.
"""

import os
import runpy
import sys
import tempfile
import zipfile
from pathlib import Path

ARCHIVE = Path(__file__).resolve().parent / "tree.zip"
PREFIX = "@kit"


def unpack(archive: Path = ARCHIVE) -> Path:
    """Unpack the tree into a new folder, keeping each file's mode; returns the folder."""
    root = Path(tempfile.mkdtemp(prefix="cap-kit-"))
    with zipfile.ZipFile(archive) as z:
        for info in z.infolist():
            path = Path(z.extract(info, root))
            if mode := (info.external_attr >> 16) & 0o777:
                os.chmod(path, mode)
    return root


def expand(arg: str, root: Path) -> str:
    if arg == PREFIX or arg.startswith(PREFIX + "/"):
        return str(root) + arg[len(PREFIX):]
    return arg


def run() -> None:
    if len(sys.argv) < 2:
        sys.exit("usage: run <script path inside the tree> [arguments]")
    root = unpack()
    script = root / sys.argv[1]
    if not script.is_file():
        sys.exit(f"no {sys.argv[1]} in the wheel's tree")
    sys.argv = [str(script), *(expand(a, root) for a in sys.argv[2:])]
    sys.path.insert(0, str(script.parent))
    harbor_dir = root / "evals" / "harbor"
    if harbor_dir.is_dir() and str(harbor_dir) not in sys.path:
        sys.path.insert(0, str(harbor_dir))
    runpy.run_path(str(script), run_name="__main__")
