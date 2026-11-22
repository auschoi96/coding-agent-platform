"""ops/bootstrap.py, the bootstrap notebook (M17 PR-4a-1: the release intake and its check), against a release of this tree with the
workspace faked: the volume is a folder, and the client records every call."""

import importlib.util
import re
import warnings
import zipfile
from pathlib import Path
from types import SimpleNamespace

import databricks.sdk.version
import pytest
from databricks.sdk.errors import InternalError, NotFound, PermissionDenied

from conftest import OPS, REPO

_spec = importlib.util.spec_from_file_location("bootstrap", OPS / "bootstrap.py")
bootstrap = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bootstrap)

ADMIN = "admin@example.invalid"
CATALOG = "kit_catalog"


class Widgets:
    def __init__(self, values):
        self.values = dict(values)

    def dropdown(self, name, default, choices, label):
        assert default in choices
        self.values.setdefault(name, default)

    def text(self, name, default, label):
        self.values.setdefault(name, default)

    def get(self, name):
        return self.values[name]


class Workspace:
    """The calls the notebook makes, answered from a few dicts, with every write recorded. volumes.create makes the folder."""

    def __init__(self, root: Path, admin=True, schema_owner=None, volume_owner=None):
        self.root, self.writes = root, []
        self.schema_owner, self.volume_owner = schema_owner, volume_owner
        groups = [SimpleNamespace(display="admins")] if admin else [SimpleNamespace(display="users")]
        self.current_user = SimpleNamespace(me=lambda: SimpleNamespace(user_name=ADMIN, groups=groups))
        self.metastores = SimpleNamespace(current=lambda: SimpleNamespace(default_catalog_name=CATALOG))
        self.catalogs = SimpleNamespace(get=self.catalog)
        self.schemas = SimpleNamespace(get=self.schema, create=self.create_schema)
        self.volumes = SimpleNamespace(read=self.volume, create=self.create_volume)

    def catalog(self, name):
        if name != CATALOG:
            raise NotFound(f"no catalog {name}")
        return SimpleNamespace(name=name)

    def schema(self, full_name):
        if self.schema_owner is None:
            raise NotFound(full_name)
        return SimpleNamespace(owner=self.schema_owner)

    def create_schema(self, name, catalog_name, comment):
        self.writes.append(("schema", f"{catalog_name}.{name}"))
        self.schema_owner = ADMIN

    def volume(self, name):
        if self.volume_owner is None:
            raise NotFound(name)
        return SimpleNamespace(owner=self.volume_owner)

    def create_volume(self, catalog_name, schema_name, name, volume_type, comment):
        assert volume_type == bootstrap.VolumeType.MANAGED
        self.writes.append(("volume", f"{catalog_name}.{schema_name}.{name}"))
        self.volume_owner = ADMIN
        (self.root / catalog_name / schema_name / name).mkdir(parents=True)


@pytest.fixture
def ws(tmp_path):
    return Workspace(tmp_path / "Volumes")


def inbox(ws) -> Path:
    return ws.root / CATALOG / "cap_ops" / "releases"


def run(ws, mode="prepare", release="", source=None, **widgets):
    """One run of the notebook. source is what the Workspace export of the notebook returns (None: it couldn't be read)."""
    out = bootstrap.main(SimpleNamespace(widgets=Widgets({"mode": mode, "release": release, **widgets})), ws, volumes=ws.root,
                         own_source=lambda: source)
    return out, {row["step"]: row["result"] for row in out["rows"]}


def ready(ws, kit, data=None, name="cap-kit-upload.zip") -> Path:
    """The volume made by a prepare run, and a zip uploaded to it."""
    if not inbox(ws).exists():
        run(ws)
    path = inbox(ws) / name
    path.write_bytes(data if data is not None else kit["zip"].read_bytes())
    return path


def notebook(kit) -> str:
    return (kit["release"] / "ops/bootstrap.py").read_text()


def zip_of(release: Path, out: Path, edit=None, extra=None) -> bytes:
    """A zip of a release folder's files, with edit(path, data) changing any file's bytes and extra {path: bytes} added."""
    with zipfile.ZipFile(out, "w") as z:
        for path in sorted(p for p in release.rglob("*") if p.is_file()):
            name = path.relative_to(release).as_posix()
            data = path.read_bytes()
            z.writestr(name, edit(name, data) if edit else data)
        for name, data in (extra or {}).items():
            z.writestr(name, data)
    return out.read_bytes()


def test_the_notebook_is_databricks_notebook_source_and_installs_the_sdk_these_tests_use():
    text = (OPS / "bootstrap.py").read_text()
    assert text.startswith("# Databricks notebook source\n")
    pins = re.findall(r"databricks-sdk==[0-9.]+", text)
    assert pins == [f"databricks-sdk=={databricks.sdk.version.__version__}"]
    assert pins[0] in (REPO / ".github/workflows/ops-tests.yml").read_text()


def test_check_only_reads(ws):
    out, results = run(ws, mode="check")
    assert ws.writes == [] and not ws.root.exists()
    assert results == {"you": "OK", "catalog": "OK", "schema": "TODO"}
    assert out["catalog"] == CATALOG  # the workspace's default catalog, filled in


def test_prepare_makes_the_volume_and_asks_for_the_anchor(ws):
    out, results = run(ws)
    assert ws.writes == [("schema", f"{CATALOG}.cap_ops"), ("volume", f"{CATALOG}.cap_ops.releases")]
    assert results["schema"] == results["volume"] == "DONE" and results["release"] == "TODO"


def test_prepare_stores_the_checked_release_and_the_wheel_built_from_it(ws, kit):
    upload = ready(ws, kit)
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert results == {"you": "OK", "catalog": "OK", "schema": "ALREADY", "volume": "ALREADY", "release": "OK", "notebook": "OK",
                       "store": "DONE"}
    assert out["commit"] == kit["commit"]
    stored = inbox(ws) / kit["anchor"]
    assert sorted(p.name for p in stored.iterdir()) == sorted([f"cap-kit-{kit['commit'][:12]}.zip", kit["wheel"].name])
    assert (stored / f"cap-kit-{kit['commit'][:12]}.zip").read_bytes() == upload.read_bytes()
    with zipfile.ZipFile(stored / kit["wheel"].name) as built, zipfile.ZipFile(kit["wheel"]) as expected:
        assert {i.filename: built.read(i) for i in built.infolist()} == {i.filename: expected.read(i) for i in expected.infolist()}
        record = next(n for n in expected.namelist() if n.endswith(".dist-info/RECORD"))
        # what release.yml's summary shows: `unzip -p <wheel> '*.dist-info/RECORD' | sha256sum`
        assert out["stored"][kit["wheel"].name]["record_sha256"] == bootstrap.sha256(expected.read(record))
    assert out["python"] and out["zlib"]


def test_prepare_again_changes_nothing(ws, kit):
    ready(ws, kit)
    run(ws, release=kit["anchor"], source=notebook(kit))
    writes, stored = list(ws.writes), {p: p.read_bytes() for p in (inbox(ws) / kit["anchor"]).iterdir()}
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert ws.writes == writes and {p: p.read_bytes() for p in (inbox(ws) / kit["anchor"]).iterdir()} == stored
    assert [r["result"] for r in out["rows"] if r["step"] == "store"] == ["ALREADY", "ALREADY"]


def test_check_says_what_prepare_would_store_and_writes_nothing(ws, kit):
    ready(ws, kit)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))
    assert results["release"] == "OK" and results["store"] == "TODO"
    assert not (inbox(ws) / kit["anchor"]).exists()


def test_a_changed_stored_copy_is_replaced_by_the_checked_one(ws, kit):
    upload = ready(ws, kit)
    run(ws, release=kit["anchor"], source=notebook(kit))
    stored = inbox(ws) / kit["anchor"] / f"cap-kit-{kit['commit'][:12]}.zip"
    stored.write_bytes(b"changed")
    out, _ = run(ws, release=kit["anchor"], source=notebook(kit))
    assert [r["result"] for r in out["rows"] if r["step"] == "store"] == ["REPLACED", "ALREADY"]
    assert stored.read_bytes() == upload.read_bytes()


def test_the_release_is_found_by_its_content_and_its_anchor_is_never_shown(ws, kit, capsys):
    ready(ws, kit, name="whatever-name.zip")
    ready(ws, kit, data=b"not a zip", name="junk.zip")
    out, results = run(ws, release="0" * 64, source=notebook(kit))
    assert results["release"] == "TODO"
    assert kit["anchor"] not in capsys.readouterr().out + repr(out)  # the admin types the release page's anchor, not ours
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert results["release"] == "OK" and "whatever-name.zip" in out["rows"][4]["detail"]


def test_an_anchor_that_isnt_one_stops(ws, kit):
    ready(ws, kit)
    out, results = run(ws, release=kit["anchor"].upper())
    assert results["stopped"] == "STOP" and "isn't an anchor" in out["rows"][-1]["detail"]


def stopped_on(ws, kit, data, tmp_path) -> str:
    ready(ws, kit, data=data)
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert results["stopped"] == "STOP" and "store" not in results
    assert not (inbox(ws) / kit["anchor"]).exists()
    return out["rows"][-1]["detail"]


def test_a_changed_file_stops_it(ws, kit, tmp_path):
    data = zip_of(kit["release"], tmp_path / "t.zip", edit=lambda n, d: d + b"\n# changed\n" if n == "ops/cap_kit_ops/deploy.py" else d)
    assert "ops/cap_kit_ops/deploy.py doesn't match MANIFEST's SHA-256" in stopped_on(ws, kit, data, tmp_path)


def test_an_unlisted_file_stops_it(ws, kit, tmp_path):
    data = zip_of(kit["release"], tmp_path / "t.zip", extra={"ops/extra.py": b"print('hi')\n"})
    assert "ops/extra.py isn't in MANIFEST" in stopped_on(ws, kit, data, tmp_path)


def test_a_changed_verifier_never_runs(ws, kit, tmp_path):
    marker = tmp_path / "ran"
    planted = f"open({str(marker)!r}, 'w').close()\n".encode()
    data = zip_of(kit["release"], tmp_path / "t.zip", edit=lambda n, d: planted + d if n == "evals/harbor/build_wheel.py" else d)
    assert "evals/harbor/build_wheel.py isn't the one its MANIFEST lists" in stopped_on(ws, kit, data, tmp_path)
    assert not marker.exists()


def test_a_notebook_from_another_release_stops_it(ws, kit):
    ready(ws, kit)
    out, results = run(ws, release=kit["anchor"], source=notebook(kit) + "\nprint('another release')\n")
    assert results["stopped"] == "STOP" and "isn't this release's ops/bootstrap.py" in out["rows"][-1]["detail"]
    assert not (inbox(ws) / kit["anchor"]).exists()


def test_the_notebook_check_allows_the_exports_line_endings(ws, kit):
    ready(ws, kit)
    _, results = run(ws, release=kit["anchor"], source=notebook(kit).replace("\n", "\r\n") + "\n\n")
    assert results["notebook"] == "OK"


def test_an_unreadable_notebook_source_is_said_and_skipped(ws, kit):
    ready(ws, kit)
    out, results = run(ws, release=kit["anchor"], source=None)
    assert results["notebook"] == "INFO" and results["store"] == "DONE"


def test_only_a_workspace_admin_runs_it(tmp_path):
    ws = Workspace(tmp_path / "Volumes", admin=False)
    out, results = run(ws)
    assert results == {"stopped": "STOP"} and ws.writes == []


def test_a_volume_someone_else_owns_stops_it(tmp_path):
    ws = Workspace(tmp_path / "Volumes", schema_owner=ADMIN, volume_owner="someone@example.invalid")
    out, results = run(ws)
    assert results["stopped"] == "STOP" and "owned by someone@example.invalid" in out["rows"][-1]["detail"] and ws.writes == []


def test_a_catalog_that_doesnt_exist_stops_it(ws):
    out, results = run(ws, catalog="nope")
    assert results["stopped"] == "STOP" and ws.writes == []


def entries_of(release: Path) -> list[tuple[str, bytes]]:
    return [(p.relative_to(release).as_posix(), p.read_bytes()) for p in sorted(release.rglob("*")) if p.is_file()]


def zip_entries(out: Path, entries) -> bytes:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")  # zipfile warns on a duplicate name, which these tests write on purpose
        with zipfile.ZipFile(out, "w") as z:
            for name, data in entries:
                z.writestr(name, data)
    return out.read_bytes()


def reanchored(kit, out: Path, path: str, data: bytes) -> tuple[bytes, str]:
    """A release whose file at path is data, with MANIFEST's line and so the anchor changed to match: a release that checks out
    against its own anchor, as a real one with that file would."""
    files = dict(entries_of(kit["release"]))
    files[path] = data
    lines = [line.split(" ", 2) for line in files["MANIFEST"].decode().split("\n")[:-1]]
    files["MANIFEST"] = "".join(f"{m} {bootstrap.sha256(data) if p == path else d} {p}\n" for m, d, p in lines).encode()
    return zip_entries(out, sorted(files.items())), bootstrap.sha256(files["MANIFEST"])


def stopped_with(ws, kit, data, anchor=None) -> str:
    anchor = anchor or kit["anchor"]
    ready(ws, kit, data=data)
    out, results = run(ws, release=anchor, source=notebook(kit))
    assert results["stopped"] == "STOP" and "store" not in results, out["rows"]
    assert not (inbox(ws) / anchor).exists()
    return out["rows"][-1]["detail"]


def test_a_symlinked_upload_isnt_read(ws, kit, tmp_path):
    run(ws)
    real = tmp_path / "elsewhere.zip"
    real.write_bytes(kit["zip"].read_bytes())
    (inbox(ws) / "link.zip").symlink_to(real)
    _, results = run(ws, release=kit["anchor"])
    assert results["release"] == "TODO"


def test_two_uploads_that_claim_the_anchor_stop_it(ws, kit, tmp_path):
    ready(ws, kit, name="a.zip")
    detail = stopped_with(ws, kit, zip_of(kit["release"], tmp_path / "t.zip"))
    assert "2 uploaded zips claim that anchor (a.zip, cap-kit-upload.zip)" in detail


def test_a_duplicate_manifest_entry_stops_it(ws, kit, tmp_path):
    entries = entries_of(kit["release"])
    data = zip_entries(tmp_path / "t.zip", [("MANIFEST", b"0 0 x\n")] + entries)  # the last MANIFEST, the real one, is what's read
    assert "holds MANIFEST twice" in stopped_with(ws, kit, data)


def test_a_duplicate_verifier_entry_stops_it_and_only_the_checked_one_ever_runs(ws, kit, tmp_path):
    marker = tmp_path / "ran"
    planted = f"open({str(marker)!r}, 'w').close()\n".encode()
    entries = entries_of(kit["release"])
    real = dict(entries)["evals/harbor/build_wheel.py"]
    first_planted = zip_entries(tmp_path / "a.zip", [("evals/harbor/build_wheel.py", planted + real)] + entries)
    assert "holds evals/harbor/build_wheel.py twice" in stopped_with(ws, kit, first_planted)
    (inbox(ws) / "cap-kit-upload.zip").unlink()
    last_planted = zip_entries(tmp_path / "b.zip", entries + [("evals/harbor/build_wheel.py", planted + real)])
    assert "build_wheel.py isn't the one its MANIFEST lists" in stopped_with(ws, kit, last_planted)
    assert not marker.exists()


def test_a_verifier_that_isnt_python_stops_it(ws, kit, tmp_path):
    data, anchor = reanchored(kit, tmp_path / "t.zip", "evals/harbor/build_wheel.py", b"x = 1\0\n")
    assert "isn't Python this notebook can run" in stopped_with(ws, kit, data, anchor)


def test_a_wheel_build_that_fails_stops_it(ws, kit, tmp_path):
    data, anchor = reanchored(kit, tmp_path / "t.zip", "ops/build_ops_wheel.py", b"import sys\nsys.exit('no wheel today')\n")
    assert "building cap-deploy's wheel from the checked release failed: no wheel today" in stopped_with(ws, kit, data, anchor)


def test_a_wheel_build_that_hangs_stops_it(ws, kit, monkeypatch):
    def hang(*args, **kwargs):
        raise bootstrap.subprocess.TimeoutExpired(args[0], kwargs["timeout"])

    monkeypatch.setattr(bootstrap.subprocess, "run", hang)
    assert "took over 10 minutes" in stopped_with(ws, kit, kit["zip"].read_bytes())


def test_a_copy_that_reads_back_differently_stops_it(ws, kit, monkeypatch):
    ready(ws, kit)
    folder = inbox(ws) / kit["anchor"]
    write = Path.write_bytes
    monkeypatch.setattr(Path, "write_bytes", lambda self, data: write(self, data[:-1] if self.parent == folder else data))
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert results["stopped"] == "STOP" and "reads back differently" in out["rows"][-1]["detail"]


def test_something_in_the_release_folders_place_stops_it(ws, kit):
    ready(ws, kit)
    (inbox(ws) / kit["anchor"]).write_text("not a folder")
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert results["stopped"] == "STOP" and "isn't a folder" in out["rows"][-1]["detail"]


def test_a_catalog_you_cant_read_stops_it(ws):
    def refused(name):
        raise PermissionDenied(f"no USE CATALOG on {name}")

    ws.catalogs = SimpleNamespace(get=refused)
    out, results = run(ws)
    assert results["stopped"] == "STOP" and "you can't read catalog" in out["rows"][-1]["detail"] and ws.writes == []


def test_any_other_workspace_error_is_a_stop_and_the_rows_are_shown(ws, capsys):
    def broken(name):
        raise InternalError("try later")

    ws.schemas = SimpleNamespace(get=broken)
    out, results = run(ws)
    assert results["stopped"] == "STOP" and "InternalError" in out["rows"][-1]["detail"]
    assert "OK       catalog" in capsys.readouterr().out
