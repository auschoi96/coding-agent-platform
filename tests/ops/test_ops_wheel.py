"""ops/build_ops_wheel.py: cap-deploy's wheel holds the release's own files and commit, and the same release builds the same wheel,
so the bootstrap builds it from the release it has checked."""

import hashlib
import zipfile

import pytest

from conftest import REPO, build_ops_wheel


def members(wheel) -> dict[str, bytes]:
    with zipfile.ZipFile(wheel) as z:
        return {i.filename: z.read(i) for i in z.infolist()}


def test_every_file_but_commit_and_metadata_is_one_the_manifest_lists(kit):
    files = members(kit["wheel"])
    listed = {line.split(" ", 2)[2]: line.split(" ", 2)[1]
              for line in (kit["release"] / "MANIFEST").read_text().split("\n")[:-1]}
    package = {n: d for n, d in files.items() if not n.startswith("cap_kit_ops-")}

    assert set(package) == {"cap_kit_ops/__init__.py", "cap_kit_ops/deploy.py", "cap_kit_ops/changes.py", "cap_kit_ops/approvals.py",
                            "cap_kit_ops/coding_agent_config.py", "cap_kit_ops/codex_managed_files.py",
                            "cap_kit_ops/data/agent_native_ownership.json", "cap_kit_ops/envelope.py",
                            "cap_kit_ops/skills_publish.py", "cap_kit_ops/model_services_overlay.py", "cap_kit_ops/tools.json",
                            "cap_kit_ops/build_wheel.py", "cap_kit_ops/COMMIT"}
    assert package["cap_kit_ops/COMMIT"].decode() == kit["commit"] + "\n"
    for name, data in package.items():
        if name != "cap_kit_ops/COMMIT":
            path = "evals/harbor/build_wheel.py" if name.endswith("/build_wheel.py") else "ops/" + name
            assert hashlib.sha256(data).hexdigest() == listed[path], name
    assert package["cap_kit_ops/build_wheel.py"] == (REPO / "evals/harbor/build_wheel.py").read_bytes()
    assert kit["wheel"].name == f"cap_kit_ops-0.1.0+{kit['commit'][:12]}-py3-none-any.whl"


def test_the_same_release_builds_the_same_wheel(kit, tmp_path):
    assert build_ops_wheel.build(kit["release"], tmp_path).read_bytes() == kit["wheel"].read_bytes()


def test_it_builds_only_from_a_release_folder(tmp_path):
    with pytest.raises(SystemExit, match="isn't a release folder"):
        build_ops_wheel.build(REPO, tmp_path)  # a checkout: its files aren't hash-checked against a MANIFEST
    (tmp_path / "plain").mkdir()
    with pytest.raises(SystemExit, match="isn't a release folder"):
        build_ops_wheel.build(tmp_path / "plain", tmp_path / "out")
