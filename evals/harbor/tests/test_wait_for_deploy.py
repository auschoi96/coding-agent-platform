"""wait_for_deploy's comparison: plain manifest keys against the installed copy (the wheel or @kit), clients: keys against the clients
volume, so a file the trials read from the volume is checked where they read it."""

import hashlib
import io
import json
import zipfile
from types import SimpleNamespace

import pytest
from wait_for_deploy import TREE, check_installed, from_dir, from_wheel, mismatches, with_published


def md5(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


@pytest.fixture
def volume(tmp_path):
    """A clients volume: the published drop-in and a changes/ folder for manifests."""
    root = tmp_path / "clients"
    (root / "policies/claude/dev/managed-settings.d").mkdir(parents=True)
    (root / "policies/claude/dev/managed-settings.d/50-cap-gateway.json").write_bytes(b'{"published": true}')
    (root / "changes").mkdir()
    return root


@pytest.fixture
def installed(tmp_path):
    root = tmp_path / "kit"
    (root / "config/dev").mkdir(parents=True)
    (root / "config/dev/client.json").write_bytes(b'{"claude_code": "2.1.312"}')
    # The wheel's own copy of the drop-in differs from the volume's: a clients: key must not read it.
    (root / "policies/claude/dev/managed-settings.d").mkdir(parents=True)
    (root / "policies/claude/dev/managed-settings.d/50-cap-gateway.json").write_bytes(b'{"template": true}')
    return root


def test_clients_keys_read_the_volume(volume, installed):
    read = with_published(from_dir(installed), volume)
    manifest = {
        "config/dev/client.json": md5(b'{"claude_code": "2.1.312"}'),
        "clients:policies/claude/dev/managed-settings.d/50-cap-gateway.json": md5(b'{"published": true}'),
    }
    assert mismatches(manifest, read) == []
    # The same path as a plain key reads the installed copy, which differs.
    assert mismatches({"policies/claude/dev/managed-settings.d/50-cap-gateway.json": md5(b'{"published": true}')}, read) == [
        "policies/claude/dev/managed-settings.d/50-cap-gateway.json"]


def test_a_missing_or_changed_published_file_differs(volume, installed):
    read = with_published(from_dir(installed), volume)
    assert mismatches({"clients:policies/claude/dev/managed-settings.d/99-gone.json": md5(b"x")}, read) == [
        "clients:policies/claude/dev/managed-settings.d/99-gone.json"]
    assert mismatches({"clients:policies/claude/dev/managed-settings.d/50-cap-gateway.json": md5(b"old")}, read) == [
        "clients:policies/claude/dev/managed-settings.d/50-cap-gateway.json"]


def test_wheel_reader_with_published(tmp_path, volume):
    tree = io.BytesIO()
    with zipfile.ZipFile(tree, "w") as z:
        z.writestr("config/dev/client.json", b"pins")
    wheel = tmp_path / "cap_kit_evals-1-py3-none-any.whl"
    with zipfile.ZipFile(wheel, "w") as z:
        z.writestr(TREE, tree.getvalue())
    read = with_published(from_wheel(wheel), volume)
    assert read("config/dev/client.json") == b"pins"
    assert read("clients:policies/claude/dev/managed-settings.d/50-cap-gateway.json") == b'{"published": true}'
    assert read("clients:config/dev/client.json") is None


def test_check_installed_takes_the_volume_from_the_manifests_folder(volume, installed):
    manifest = {"config/dev/client.json": md5(b'{"claude_code": "2.1.312"}'),
                "clients:policies/claude/dev/managed-settings.d/50-cap-gateway.json": md5(b'{"published": true}')}
    (volume / "changes/abc.json").write_text(json.dumps(manifest))
    check_installed(SimpleNamespace(manifests=str(volume / "changes"), bundle_root=str(installed)))
    (volume / "policies/claude/dev/managed-settings.d/50-cap-gateway.json").write_bytes(b"changed")
    with pytest.raises(RuntimeError, match="1 of 2 files differ"):
        check_installed(SimpleNamespace(manifests=str(volume / "changes"), bundle_root=str(installed)))
