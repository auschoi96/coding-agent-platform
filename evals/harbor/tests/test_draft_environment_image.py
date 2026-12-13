"""Unit and security tests for `cap_harbor.draft_change` action `draft_environment_image` (Studio P2-2)."""

from __future__ import annotations

import hashlib
import json
import sys
import zipfile
from pathlib import Path

import pytest
import yaml

HARBOR_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = HARBOR_ROOT.parent.parent
if str(HARBOR_ROOT) not in sys.path:
    sys.path.insert(0, str(HARBOR_ROOT))

from cap_harbor import draft_change, plain_yaml  # noqa: E402

CHANGES_PY_SRC = REPO_ROOT / "ops" / "cap_kit_ops" / "changes.py"
CODING_AGENT_CONFIG_PY_SRC = REPO_ROOT / "ops" / "cap_kit_ops" / "coding_agent_config.py"
ENV = "dev"
COMMIT_SHA = "a" * 40


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_release_zip(releases_vol: Path) -> str:
    entries = sorted(
        [
            ("COMMIT", "100644", f"{COMMIT_SHA}\n".encode("utf-8")),
            ("ops/cap_kit_ops/changes.py", "100644", CHANGES_PY_SRC.read_bytes()),
            ("ops/cap_kit_ops/coding_agent_config.py", "100644", CODING_AGENT_CONFIG_PY_SRC.read_bytes()),
            (
                "ops/cap_kit_ops/data/agent_native_ownership.json",
                "100644",
                (REPO_ROOT / "ops" / "cap_kit_ops" / "data" / "agent_native_ownership.json").read_bytes(),
            ),
            (
                "ops/cap_kit_ops/model_services_overlay.py",
                "100644",
                (REPO_ROOT / "ops" / "cap_kit_ops" / "model_services_overlay.py").read_bytes(),
            ),
        ],
        key=lambda item: item[0],
    )
    manifest_bytes = "".join(f"{m} {_sha256(d)} {p}\n" for p, m, d in entries).encode("utf-8")
    base_release = _sha256(manifest_bytes)
    rel_dir = releases_vol / base_release
    rel_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(rel_dir / "cap-kit-test.zip", "w") as zf:
        zf.writestr("MANIFEST", manifest_bytes)
        for p, _m, d in entries:
            zf.writestr(p, d)
    return base_release


def _make_installed(installed_vol: Path, env: str = ENV) -> str:
    files = {
        f"config/{env}/kit.yaml": b'catalog: "test_cat"\n',
        f"config/{env}/coding-agent-config.json": b'{"version": 1}\n',
        f"config/{env}/kill-switch.json": b'{"killed": []}\n',
        f"config/{env}/client.json": b'{"claude_code_version": "1.0.0"}\n',
    }
    manifest_lines = []
    for rel, data in sorted(files.items()):
        manifest_lines.append(f"100644 {_sha256(data)} {rel}\n")
    installed_digest = _sha256("".join(manifest_lines).encode("utf-8"))
    inst_dir = installed_vol / env / installed_digest
    for rel, data in files.items():
        p = inst_dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    return installed_digest


def test_draft_environment_image_set_and_remove_plain_yaml(tmp_path: Path) -> None:
    assert "draft_environment_image" in draft_change.ACTIONS
    releases_vol = tmp_path / "releases"
    installed_vol = tmp_path / "installed"
    changes_vol = tmp_path / "changes"
    changes_vol.mkdir()

    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed(installed_vol)

    edits = {
        "mode": "set_image",
        "slug": "python-data",
        "base_image": f"ubuntu:24.04@sha256:{'a' * 64}",
        "uc_volume_wheels": [
            {
                "path": "/Volumes/test_cat/cap_evals/upload_inbox/custom_sdk-1.0.0-py3-none-any.whl",
                "sha256": "b" * 64,
            }
        ],
        "apt_packages": ["git", "jq"],
        "allowed_cli_executables": ["custom-cli"],
        "artifact_registry_tag": "registry.example.invalid/cap/sandbox:python-data-v1",
        "description": "Governed custom data image",
    }

    summary = draft_change.draft_change(
        action="draft_environment_image",
        env=ENV,
        change_id="img-pin-01",
        base_release=base_release,
        installed_digest=installed_digest,
        releases_volume=releases_vol,
        inputs_volume=installed_vol,
        changes_volume=changes_vol,
        edits_json=json.dumps(edits),
        note="Pin python-data image",
        by="alice@example.com",
    )

    rel_target = f"evals/harbor/envs/{ENV}/images/python-data.yaml"
    assert f"add {rel_target}" in summary["files"]
    written = (changes_vol / "img-pin-01" / "files" / rel_target).read_text(encoding="utf-8")
    assert plain_yaml.problems(written) == []
    doc = yaml.safe_load(written)
    assert doc["slug"] == "python-data"
    assert doc["base_image"] == edits["base_image"]
    assert doc["artifact_registry_tag"] == edits["artifact_registry_tag"]

    # Also test remove_image against an installed tree that already contains the image pin.
    new_digest = summary["tree"][1]
    inst_with_img = installed_vol / ENV / new_digest
    for src_p in (installed_vol / ENV / installed_digest).rglob("*"):
        if src_p.is_file():
            dst = inst_with_img / src_p.relative_to(installed_vol / ENV / installed_digest)
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(src_p.read_bytes())
    dst_img = inst_with_img / rel_target
    dst_img.parent.mkdir(parents=True, exist_ok=True)
    dst_img.write_text(written, encoding="utf-8")

    rm_summary = draft_change.draft_change(
        action="draft_environment_image",
        env=ENV,
        change_id="img-pin-rm-01",
        base_release=base_release,
        installed_digest=new_digest,
        releases_volume=releases_vol,
        inputs_volume=installed_vol,
        changes_volume=changes_vol,
        edits_json=json.dumps({"mode": "remove_image", "slug": "python-data"}),
        note="Remove python-data image",
        by="alice@example.com",
    )
    assert f"delete {rel_target}" in rm_summary["files"]


def test_draft_environment_image_refuses_unpinned_and_banned_inputs(tmp_path: Path) -> None:
    releases_vol = tmp_path / "releases"
    installed_vol = tmp_path / "installed"
    changes_vol = tmp_path / "changes"
    changes_vol.mkdir()
    base_release = _make_release_zip(releases_vol)
    installed_digest = _make_installed(installed_vol)

    base_edits = {
        "mode": "set_image",
        "slug": "python-data",
        "base_image": f"ubuntu:24.04@sha256:{'a' * 64}",
        "uc_volume_wheels": [],
        "apt_packages": ["git"],
        "allowed_cli_executables": ["custom-cli"],
        "artifact_registry_tag": "registry.example.invalid/cap/sandbox:python-data-v1",
    }

    for bad_patch in (
        {"base_image": "ubuntu:24.04"},
        {"artifact_registry_tag": "registry.example.invalid/cap/sandbox:latest"},
        {"apt_packages": ["netcat-openbsd"]},
        {"allowed_cli_executables": ["python3"]},
        {"uc_volume_wheels": [{"path": "/Volumes/test_cat/s/v/a.whl", "sha256": "deadbeef"}]},
    ):
        with pytest.raises(ValueError):
            draft_change.draft_change(
                action="draft_environment_image",
                env=ENV,
                change_id="img-bad-01",
                base_release=base_release,
                installed_digest=installed_digest,
                releases_volume=releases_vol,
                inputs_volume=installed_vol,
                changes_volume=changes_vol,
                edits_json=json.dumps({**base_edits, **bad_patch}),
                note="bad",
                by="alice@example.com",
            )
