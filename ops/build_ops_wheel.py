"""Build cap-deploy's wheel, cap_kit_ops, from a release folder (M17 PR-2a), with the standard library only.

The wheel holds:
- ops/cap_kit_ops/*, as cap_kit_ops/*;
- evals/harbor/build_wheel.py as cap_kit_ops/build_wheel.py, the verifier cap-deploy runs (never the release's own copy, which it
  checks against this one);
- the release's COMMIT as cap_kit_ops/COMMIT, so cap-deploy refuses any other release.

Every file but COMMIT and the metadata is byte for byte a file the release's MANIFEST lists. The files come through
build_wheel.repo_files in manifest mode, which checks each against MANIFEST. Run it on a release folder that --verify-release has
checked: release.yml runs it from the reviewed checkout, as a build test, and the bootstrap notebook (ops/bootstrap.py) runs the
release's own copy, once it has checked that release against the anchor the admin typed. The wheel isn't published.

    python3 ops/build_ops_wheel.py --release <verified release folder> --out <dir>
"""

import argparse
import importlib.util
import re
import zipfile
from pathlib import Path


def load_build_wheel():
    """The checkout's own build_wheel.py: this script runs from the reviewed checkout, beside it."""
    spec = importlib.util.spec_from_file_location("build_wheel", Path(__file__).resolve().parents[1] / "evals" / "harbor" / "build_wheel.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


build_wheel = load_build_wheel()
NAME = "cap_kit_ops"
SOURCES = ["ops/cap_kit_ops", "evals/harbor/build_wheel.py"]


def package_files(release: Path) -> list[tuple[str, bytes]]:
    if (release / ".git").exists() or not (release / build_wheel.MANIFEST).is_file():
        build_wheel.refuse(f"{release} isn't a release folder: build cap-deploy's wheel from a verified release, not a checkout")
    files = []
    for path, _, data in build_wheel.repo_files(release, SOURCES):
        name = f"{NAME}/build_wheel.py" if path == "evals/harbor/build_wheel.py" else NAME + path[len("ops/cap_kit_ops"):]
        files.append((name, data))
    if len({n for n, _ in files}) != len(files):
        build_wheel.refuse("ops/cap_kit_ops tracks a build_wheel.py, which is the name the vendored verifier takes")
    commit = (release / build_wheel.COMMIT).read_text()
    if not re.fullmatch(r"[0-9a-f]{40}\n", commit):
        build_wheel.refuse(f"{release / build_wheel.COMMIT} isn't a full commit SHA and a newline")
    return sorted(files + [(f"{NAME}/COMMIT", commit.encode())])


def build(release: Path, out: Path) -> Path:
    files = package_files(release)
    commit = dict(files)[f"{NAME}/COMMIT"].decode().strip()
    version = f"0.1.0+{commit[:12]}"
    dist_info = f"{NAME}-{version}.dist-info"
    entries = [build_wheel.entry(name, data) for name, data in files] + [
        build_wheel.entry(f"{dist_info}/METADATA", (f"Metadata-Version: 2.1\nName: {NAME}\nVersion: {version}\n"
                                                    "Summary: cap-deploy, the coding-agent platform kit's deployer\n"
                                                    "Requires-Python: >=3.12\n").encode()),
        build_wheel.entry(f"{dist_info}/WHEEL", b"Wheel-Version: 1.0\nGenerator: ops/build_ops_wheel.py\nRoot-Is-Purelib: true\n"
                                                b"Tag: py3-none-any\n"),
    ]
    record = "\n".join([build_wheel.record_line(i.filename, d) for i, d in entries] + [f"{dist_info}/RECORD,,"]) + "\n"
    entries.append(build_wheel.entry(f"{dist_info}/RECORD", record.encode()))
    out.mkdir(parents=True, exist_ok=True)
    wheel = out / f"{NAME}-{version}-py3-none-any.whl"
    with zipfile.ZipFile(wheel, "w") as z:
        for info, data in entries:
            z.writestr(info, data, compresslevel=9)
    print(f"{wheel} ({len(files)} files, release commit {commit})")
    return wheel


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--release", required=True, help="A release folder that build_wheel.py --verify-release has checked")
    p.add_argument("--out", required=True, help="Directory for the wheel")
    a = p.parse_args()
    build(Path(a.release).resolve(), Path(a.out).resolve())


if __name__ == "__main__":
    main()
