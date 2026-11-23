"""ops/bootstrap.py, the bootstrap notebook (M17 PR-4a-1: the release intake and its check; PR-4a-2: the kit's identities and access),
against a release of this tree with the workspace faked: the volume is a folder, and the client records every write."""

import importlib.util
import json
import re
import shutil
import subprocess
import warnings
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import databricks.sdk.version
import pytest
from databricks.sdk.errors import InternalError, NotFound, PermissionDenied, ResourceConflict
from databricks.sdk.service.iam import GrantRule

from conftest import OPS, REPO
from test_deploy import real_terraform

_spec = importlib.util.spec_from_file_location("bootstrap", OPS / "bootstrap.py")
bootstrap = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bootstrap)

ADMIN = "admin@example.invalid"
CATALOG = "kit_catalog"
ACCOUNT = "0a1b2c3d-0000-4000-8000-00000000abcd"
NOW = datetime(2026, 11, 22, 12, tzinfo=timezone.utc)
SECRET = "the-minted-secret-VALUE-must-never-show"  # what the fake mints for cap-trial
MANAGER = GrantRule(role="roles/servicePrincipal.manager", principals=[f"users/{ADMIN}"])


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


def stamp(when: datetime) -> str:
    return when.strftime("%Y-%m-%dT%H:%M:%SZ")


class Workspace:
    """The calls the notebook makes, answered from a few dicts, with every write recorded. volumes.create makes the folder. A new SP
    gets its creator as Manager in its rule set, as the admin's create does."""

    def __init__(self, root: Path, admin=True, schema_owner=None, volume_owner=None, account=ACCOUNT, well_known=None):
        self.root, self.writes = root, []
        self.owners = {f"{CATALOG}.cap_ops": schema_owner} if schema_owner else {}
        self.volume_owner = volume_owner
        groups = [SimpleNamespace(display="admins")] if admin else [SimpleNamespace(display="users")]
        self.config = SimpleNamespace(host="https://ws.example.invalid", account_id=account)
        self.get_workspace_id = lambda: 1234
        self.tracing = None  # the workspace's tracing config (None: it doesn't answer)
        self.warehouses = SimpleNamespace(list=lambda: [SimpleNamespace(id="wh1", name="Starter")], get=self.warehouse)
        self.well_known = well_known  # what /.well-known/databricks-config says the account is (None: it doesn't answer)
        self.current_user = SimpleNamespace(me=lambda: SimpleNamespace(user_name=ADMIN, groups=groups))
        self.metastores = SimpleNamespace(current=lambda: SimpleNamespace(default_catalog_name=CATALOG))
        self.catalogs = SimpleNamespace(get=self.catalog)
        self.schemas = SimpleNamespace(get=self.schema, create=self.create_schema)
        self.volumes = SimpleNamespace(read=self.volume, create=self.create_volume)
        self.sps: dict[str, list] = {}
        self.service_principals = SimpleNamespace(list=self.list_sps, create=self.create_sp)
        self.admin_members: list[str] = []
        self.groups = SimpleNamespace(list=self.list_groups, patch=self.patch_group)
        self.rule_sets: dict[str, tuple[str, list]] = {}
        self.conflicts = 0
        self.account_access_control_proxy = SimpleNamespace(get_rule_set=self.get_rule_set, update_rule_set=self.update_rule_set)
        self.grants: dict[tuple, set] = {}
        self.api_client = SimpleNamespace(do=self.api)
        self.uc_secrets: dict[str, SimpleNamespace] = {}
        self.stored_values: dict[str, str] = {}
        self.fail_store = False
        self.secrets_uc = SimpleNamespace(get_secret=self.get_secret, create_secret=self.create_secret)
        self.sp_secrets: dict[str, dict] = {}
        self.service_principal_secrets_proxy = SimpleNamespace(create=self.mint, list=self.list_sp_secrets, delete=self.delete_sp_secret)

    def catalog(self, name):
        if name != CATALOG:
            raise NotFound(f"no catalog {name}")
        return SimpleNamespace(name=name)

    def schema(self, full_name):
        if full_name not in self.owners:
            raise NotFound(full_name)
        return SimpleNamespace(owner=self.owners[full_name])

    def create_schema(self, name, catalog_name, comment):
        self.writes.append(("schema", f"{catalog_name}.{name}"))
        self.owners[f"{catalog_name}.{name}"] = ADMIN

    def volume(self, name):
        if self.volume_owner is None:
            raise NotFound(name)
        return SimpleNamespace(owner=self.volume_owner)

    def create_volume(self, catalog_name, schema_name, name, volume_type, comment):
        assert volume_type == bootstrap.VolumeType.MANAGED
        self.writes.append(("volume", f"{catalog_name}.{schema_name}.{name}"))
        self.volume_owner = ADMIN
        (self.root / catalog_name / schema_name / name).mkdir(parents=True)

    def add_sp(self, name, manager=ADMIN):
        n = sum(len(v) for v in self.sps.values()) + 1
        sp = SimpleNamespace(display_name=name, application_id=f"00000000-0000-4000-8000-{n:012d}", id=str(1000 + n))
        self.sps.setdefault(name, []).append(sp)
        self.rule_sets[rule_set_of(sp.application_id)] = ("e0", [GrantRule(role=MANAGER.role, principals=[f"users/{manager}"])])
        return sp

    def list_sps(self, filter):
        return list(self.sps.get(re.fullmatch(r'displayName eq "(.+)"', filter)[1], []))

    def create_sp(self, display_name, active):
        assert active is True
        self.writes.append(("sp", display_name))
        return self.add_sp(display_name)

    def list_groups(self, filter, attributes):
        assert filter == 'displayName eq "admins"'
        return [SimpleNamespace(id="g-admins", members=[SimpleNamespace(value=v) for v in self.admin_members])]

    def patch_group(self, id, operations, schemas):
        for op in operations:
            assert op.op == bootstrap.PatchOp.ADD and op.path == "members"
            self.admin_members.extend(v["value"] for v in op.value)
        self.writes.append(("admins", id))

    def get_rule_set(self, name, etag):
        current, rules = self.rule_sets[name]
        return SimpleNamespace(name=name, etag=current, grant_rules=[GrantRule(role=r.role, principals=list(r.principals)) for r in rules])

    def update_rule_set(self, name, rule_set):
        current, _ = self.rule_sets[name]
        if self.conflicts:
            self.conflicts -= 1
            self.rule_sets[name] = (current + "+", self.rule_sets[name][1])
            raise ResourceConflict("the etag moved")
        if rule_set.etag != current:
            raise ResourceConflict("stale etag")
        self.rule_sets[name] = (current + "'", rule_set.grant_rules)
        self.writes.append(("rule set", name))

    def warehouse(self, id):
        if id != "wh1":
            raise NotFound(f"no warehouse {id}")
        return SimpleNamespace(id=id)

    def api(self, method, path, query=None, body=None):
        if path == "/api/ai-gateway/v2/tracing-config/workspace/1234":
            if self.tracing is None:
                raise NotFound(path)
            return self.tracing
        if path == "/.well-known/databricks-config":
            if self.well_known is None:
                raise NotFound(path)
            return {"account_id": self.well_known, "workspace_id": "1"}
        securable, full = re.fullmatch(r"/api/2.1/unity-catalog/permissions/(\w+)/(.+)", path).groups()
        if method == "GET":
            have = sorted(self.grants.get((securable, full, query["principal"]), set()))
            return {"privilege_assignments": [{"principal": query["principal"], "privileges": have}] if have else []}
        for change in body["changes"]:
            self.grants.setdefault((securable, full, change["principal"]), set()).update(change["add"])
            self.writes.append(("grant", securable, full, change["principal"], tuple(change["add"])))
        return {}

    def get_secret(self, full_name, include_value):
        assert include_value is False
        if full_name not in self.uc_secrets:
            raise NotFound(full_name)
        return self.uc_secrets[full_name]

    def create_secret(self, secret):
        if self.fail_store:
            raise InternalError(f"refused {secret.value}")  # an error text holding the value must not reach the output either
        full = f"{secret.catalog_name}.{secret.schema_name}.{secret.name}"
        self.uc_secrets[full] = SimpleNamespace(full_name=full, comment=secret.comment)
        self.stored_values[full] = secret.value
        self.writes.append(("uc secret", full, secret.expire_time.ToJsonString()))

    def mint(self, service_principal_id, lifetime):
        expire = stamp(NOW + timedelta(seconds=int(lifetime.removesuffix("s"))))
        secret_id = f"secret-{len(self.sp_secrets.get(service_principal_id, {})) + 1}"
        self.sp_secrets.setdefault(service_principal_id, {})[secret_id] = expire
        self.writes.append(("sp secret", service_principal_id))
        return SimpleNamespace(id=secret_id, secret=SECRET, expire_time=expire)

    def list_sp_secrets(self, service_principal_id):
        return [SimpleNamespace(id=k, expire_time=v) for k, v in self.sp_secrets.get(service_principal_id, {}).items()]

    def delete_sp_secret(self, service_principal_id, secret_id):
        del self.sp_secrets[service_principal_id][secret_id]
        self.writes.append(("deleted sp secret", service_principal_id, secret_id))


def rule_set_of(application_id: str) -> str:
    return f"accounts/{ACCOUNT}/servicePrincipals/{application_id}/ruleSets/default"


@pytest.fixture
def ws(tmp_path):
    return Workspace(tmp_path / "Volumes")


def inbox(ws) -> Path:
    return ws.root / CATALOG / "cap_ops" / "releases"


def run(ws, mode="prepare", release="", source=None, token_check=lambda client_id, secret: None, now=NOW, **widgets):
    """One run of the notebook. source is what the Workspace export of the notebook returns (None: it couldn't be read)."""
    out = bootstrap.main(SimpleNamespace(widgets=Widgets({"mode": mode, "release": release, **widgets})), ws, volumes=ws.root,
                         own_source=lambda: source, token_check=token_check, now=now)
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
    assert {k: results[k] for k in ("you", "catalog", "schema", "volume", "release", "notebook", "store")} == {
        "you": "OK", "catalog": "OK", "schema": "ALREADY", "volume": "ALREADY", "release": "OK", "notebook": "OK", "store": "DONE"}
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


# PR-4a-2: the kit's identities and access.

IDENTITY_STEPS = ["sp cap-ci", "sp cap-probe", "sp cap-eval", "sp cap-trial", "admins", "run as", "grant catalog", "secrets schema",
                  "secret", "grant schema", "grant secret", "grant volume"]


def prepared(ws, kit, **widgets):
    ready(ws, kit)
    widgets.setdefault("confirm", "yes")  # PR-4a-3's config confirm; its own tests leave it out
    widgets.setdefault("warehouse", "wh1")  # typed, never defaulted
    return run(ws, release=kit["anchor"], source=notebook(kit), **widgets)


def record_of(ws, env="prod") -> dict:
    return json.loads((inbox(ws) / "config" / env / "identities.json").read_text())


def app(ws, name) -> str:
    return ws.sps[name][0].application_id


def test_prepare_makes_the_identities_and_their_access_and_records_them(ws, kit):
    out, results = prepared(ws, kit)
    assert [results[s] for s in IDENTITY_STEPS] == ["DONE"] * len(IDENTITY_STEPS), out["rows"]
    assert results["account"] == "OK"
    ci, ev = app(ws, "cap-ci"), app(ws, "cap-eval")
    assert ws.admin_members == [ws.sps["cap-ci"][0].id]
    _, rules = ws.rule_sets[rule_set_of(ci)]
    assert [(r.role, r.principals) for r in rules] == [(MANAGER.role, MANAGER.principals),
                                                       ("roles/servicePrincipal.user", [f"users/{ADMIN}"])]
    assert ws.grants[("catalog", CATALOG, ci)] == {"USE_CATALOG", "USE_SCHEMA", "CREATE_SCHEMA", "MANAGE"}
    assert ws.grants[("schema", f"{CATALOG}.cap_secrets", ev)] == {"USE_SCHEMA"}
    assert ws.grants[("secret", f"{CATALOG}.cap_secrets.cap_trial_oauth", ev)] == {"READ_SECRET"}
    assert ws.grants[("volume", f"{CATALOG}.cap_ops.releases", ci)] == {"READ_VOLUME"}
    assert ("schema", f"{CATALOG}.cap_secrets") in ws.writes
    trial = ws.sps["cap-trial"][0]
    assert ws.stored_values == {f"{CATALOG}.cap_secrets.cap_trial_oauth": SECRET}
    comment = ws.uc_secrets[f"{CATALOG}.cap_secrets.cap_trial_oauth"].comment
    assert f"SP secret id secret-1, expires {stamp(NOW + timedelta(days=90))}" in comment and trial.application_id in comment
    assert ("uc secret", f"{CATALOG}.cap_secrets.cap_trial_oauth", stamp(NOW + timedelta(days=90))) in ws.writes
    record = record_of(ws)
    assert record["account_id"] == ACCOUNT and record["account_id_source"] == "the workspace's host metadata"
    assert record["service_principals"] == {n: {"application_id": sps[0].application_id, "id": sps[0].id,
                                                **({"admins": "added"} if n == "cap-ci" else {})} for n, sps in ws.sps.items()}
    assert out["identities"]["service_principals"] == record["service_principals"]


def test_a_second_prepare_writes_nothing(ws, kit):
    prepared(ws, kit)
    writes, record = list(ws.writes), (inbox(ws) / "config/prod/identities.json").stat().st_mtime_ns
    out, results = prepared(ws, kit)
    assert ws.writes == writes and (inbox(ws) / "config/prod/identities.json").stat().st_mtime_ns == record
    assert [results[s] for s in IDENTITY_STEPS] == ["ALREADY"] * len(IDENTITY_STEPS), out["rows"]


def test_check_reads_the_identities_and_writes_nothing(ws, kit):
    ready(ws, kit)
    writes = list(ws.writes)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))
    assert ws.writes == writes and not (inbox(ws) / "config").exists()
    assert [results[f"sp {n}"] for n in bootstrap.SERVICE_PRINCIPALS] == ["TODO"] * 4 and results["access"] == "TODO"
    prepared(ws, kit)
    writes = list(ws.writes)
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit))
    assert ws.writes == writes and [results[s] for s in IDENTITY_STEPS] == ["ALREADY"] * len(IDENTITY_STEPS)


def test_the_minted_secret_shows_nowhere(ws, kit, capsys):
    out, results = prepared(ws, kit)
    assert results["secret"] == "DONE"
    printed = capsys.readouterr()
    assert SECRET not in printed.out + printed.err + json.dumps(out) + repr(out)
    assert SECRET not in (inbox(ws) / "config/prod/identities.json").read_text()
    assert list(ws.stored_values.values()) == [SECRET]  # the one place it goes


def test_a_secret_that_fails_its_check_is_deleted_again_and_shown_nowhere(ws, kit, capsys):
    def refused(client_id, secret):
        raise bootstrap.Stop("no token could be minted with cap-trial's new secret within 60 s (ValueError)")

    out, results = prepared(ws, kit, token_check=refused)
    assert results["stopped"] == "STOP" and "1 minted SP secret(s) deleted again" in out["rows"][-1]["detail"]
    trial = ws.sps["cap-trial"][0]
    assert ws.sp_secrets[trial.id] == {} and ("deleted sp secret", trial.id, "secret-1") in ws.writes and ws.stored_values == {}
    printed = capsys.readouterr()
    assert SECRET not in printed.out + printed.err + json.dumps(out)


def test_a_secret_that_cant_be_stored_is_deleted_again_and_shown_nowhere(ws, kit, capsys):
    ready(ws, kit)
    ws.fail_store = True
    out, results = run(ws, release=kit["anchor"], source=notebook(kit))
    assert results["stopped"] == "STOP" and "(InternalError)" in out["rows"][-1]["detail"]
    assert ws.sp_secrets[ws.sps["cap-trial"][0].id] == {}
    printed = capsys.readouterr()
    assert SECRET not in printed.out + printed.err + json.dumps(out)
    ws.fail_store = False
    _, results = run(ws, release=kit["anchor"], source=notebook(kit))  # the next prepare mints a new one
    assert results["secret"] == "DONE"


@pytest.mark.parametrize("days, result, says", [(60, "ALREADY", "expires"), (10, "FIX", "in 10 days"), (-1, "FIX", "expired")])
def test_a_kept_secret_is_checked_against_its_expiry(ws, kit, days, result, says):
    prepared(ws, kit)
    trial = ws.sps["cap-trial"][0]
    ws.sp_secrets[trial.id]["secret-1"] = stamp(NOW + timedelta(days=days))
    writes = list(ws.writes)
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "secret")
    assert row["result"] == result and says in row["detail"] and ws.writes == writes


def test_a_kept_secret_whose_sp_secret_is_gone_is_a_fix(ws, kit):
    prepared(ws, kit)
    ws.sp_secrets[ws.sps["cap-trial"][0].id] = {}
    out, results = prepared(ws, kit)
    assert results["secret"] == "FIX" and "no SP secret its comment names" in next(r for r in out["rows"] if r["step"] == "secret")["detail"]
    assert results["grant secret"] == "ALREADY"  # the secret is still there, so its grant is still checked


def test_an_sp_someone_else_made_stops_it_until_its_id_is_typed(ws, kit):
    theirs = ws.add_sp("cap-eval", manager="someone@example.invalid")
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and f"(application ID {theirs.application_id})" in out["rows"][-1]["detail"]
    assert results["sp cap-ci"] == "DONE" and "sp cap-eval" not in results  # created ones are recorded as they're made
    out, results = run(ws, release=kit["anchor"], source=notebook(kit), adopt=theirs.application_id)
    assert results["sp cap-eval"] == "ADOPTED" and results["sp cap-ci"] == "ALREADY" and len(ws.sps["cap-eval"]) == 1
    assert record_of(ws)["service_principals"]["cap-eval"] == {"application_id": theirs.application_id, "id": theirs.id}


def test_a_recorded_sp_that_is_gone_or_another_stops_it(ws, kit):
    prepared(ws, kit)
    probe = ws.sps.pop("cap-probe")
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and "no service principal of that name exists" in out["rows"][-1]["detail"]
    ws.sps["cap-probe"] = probe
    ws.add_sp("cap-probe")
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and "2 service principals are named cap-probe" in out["rows"][-1]["detail"]
    ws.sps["cap-probe"] = ws.sps["cap-probe"][1:]
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and "the record names" in out["rows"][-1]["detail"]


def test_the_account_id_comes_from_the_workspace_or_the_widget_and_they_must_agree(ws, kit, tmp_path):
    out, results = prepared(ws, kit, account="11111111-0000-4000-8000-000000000000")
    assert results["stopped"] == "STOP" and "the account widget says" in out["rows"][-1]["detail"] and "sp cap-ci" not in results
    unknown = Workspace(tmp_path / "other", account=None)
    out, results = prepared(unknown, kit)
    assert results["stopped"] == "STOP" and "wasn't read (NotFound): type it in the account widget" in out["rows"][-1]["detail"]
    out, results = prepared(unknown, kit, account=ACCOUNT)
    assert results["sp cap-ci"] == "DONE" and record_of(unknown)["account_id_source"] == "the account widget"
    unknown.config.account_id = "22222222-0000-4000-8000-000000000000"
    out, results = prepared(unknown, kit)
    assert results["stopped"] == "STOP" and "another account's record" in out["rows"][-1]["detail"]


def test_the_run_as_rule_keeps_every_rule_and_retries_a_moved_etag(ws, kit):
    ci = ws.add_sp("cap-ci")
    other = GrantRule(role="roles/servicePrincipal.user", principals=["groups/deployers"])
    ws.rule_sets[rule_set_of(ci.application_id)] = ("e0", [MANAGER, other])
    ws.conflicts = 1
    out, results = prepared(ws, kit, adopt=ci.application_id)
    assert results["run as"] == "DONE"
    _, rules = ws.rule_sets[rule_set_of(ci.application_id)]
    assert [(r.role, r.principals) for r in rules] == [(MANAGER.role, MANAGER.principals),
                                                       ("roles/servicePrincipal.user", ["groups/deployers", f"users/{ADMIN}"])]


def test_a_rule_set_you_cant_change_stops_it(ws, kit):
    def refused(name, rule_set):
        raise PermissionDenied("not a manager")

    ws.account_access_control_proxy = SimpleNamespace(get_rule_set=ws.get_rule_set, update_rule_set=refused)
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and "you can't change cap-ci's rule set" in out["rows"][-1]["detail"]


def test_an_environment_name_that_isnt_one_stops_it(ws, kit):
    out, results = prepared(ws, kit, env="Prod_1")
    assert results["stopped"] == "STOP" and "environment 'Prod_1'" in out["rows"][-1]["detail"] and "sp cap-ci" not in results


def test_api_times_read_with_or_without_fractions():
    assert bootstrap.instant("2026-12-15T12:00:00Z") == datetime(2026, 12, 15, 12, tzinfo=timezone.utc)
    assert bootstrap.instant("2026-12-15T12:00:00.123456789Z") == datetime(2026, 12, 15, 12, tzinfo=timezone.utc)
    with pytest.raises(bootstrap.Stop):
        bootstrap.instant("soon")


def test_an_adopted_cap_ci_already_in_admins_is_shown_as_found_on_every_run(ws, kit):
    ci = ws.add_sp("cap-ci")
    ws.admin_members.append(ci.id)
    out, results = prepared(ws, kit, adopt=ci.application_id)
    assert results["sp cap-ci"] == "ADOPTED" and results["admins"] == "FOUND" and ("admins", "g-admins") not in ws.writes
    assert record_of(ws)["service_principals"]["cap-ci"]["admins"] == "found"
    _, results = prepared(ws, kit, adopt=ci.application_id)
    assert results["admins"] == "FOUND"


def test_a_record_whose_scim_id_was_changed_stops_before_anything_uses_it(ws, kit):
    prepared(ws, kit)
    record = record_of(ws)
    record["service_principals"]["cap-ci"]["id"] = "9999"  # someone else's principal
    (inbox(ws) / "config/prod/identities.json").write_text(json.dumps(record))
    writes = list(ws.writes)
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and "SCIM ID 9999" in out["rows"][-1]["detail"] and ws.writes == writes
    assert "9999" not in ws.admin_members


def test_a_create_that_fails_after_minting_leaves_no_secret_behind(ws, kit, capsys):
    mint = ws.mint

    def mints_then_fails(service_principal_id, lifetime):
        mint(service_principal_id, lifetime)
        raise InternalError(f"timed out reading the reply {SECRET}")

    ws.service_principal_secrets_proxy = SimpleNamespace(create=mints_then_fails, list=ws.list_sp_secrets, delete=ws.delete_sp_secret)
    out, results = prepared(ws, kit)
    trial = ws.sps["cap-trial"][0]
    assert results["stopped"] == "STOP" and "1 minted SP secret(s) deleted again" in out["rows"][-1]["detail"]
    assert ws.sp_secrets[trial.id] == {} and ws.stored_values == {}
    printed = capsys.readouterr()
    assert SECRET not in printed.out + printed.err + json.dumps(out)


def test_an_unexpected_error_is_a_stop_that_shows_only_its_class(ws, kit, capsys):
    def broken(filter, attributes):
        raise RuntimeError(f"a body holding {SECRET}")

    ws.groups = SimpleNamespace(list=broken, patch=ws.patch_group)
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and out["rows"][-1]["detail"] == "an unexpected RuntimeError stopped the notebook"
    printed = capsys.readouterr()
    assert SECRET not in printed.out + printed.err + json.dumps(out)


def test_cap_ci_is_recorded_as_added_before_the_patch(ws, kit):
    patch = ws.patch_group
    calls = []

    def fails_once(id, operations, schemas):
        calls.append(id)
        if len(calls) == 1:
            raise InternalError("try later")
        patch(id, operations, schemas)

    ws.groups = SimpleNamespace(list=ws.list_groups, patch=fails_once)
    out, results = prepared(ws, kit)
    assert results["stopped"] == "STOP" and record_of(ws)["service_principals"]["cap-ci"]["admins"] == "added"
    _, results = prepared(ws, kit)
    assert results["admins"] == "DONE"
    _, results = prepared(ws, kit)
    assert results["admins"] == "ALREADY"


def test_the_account_id_is_read_from_the_endpoint_when_the_sdk_has_none(ws, kit, tmp_path):
    serverless = Workspace(tmp_path / "serverless", account=None, well_known=ACCOUNT)  # as a serverless notebook's client was
    out, results = prepared(serverless, kit)
    assert results["account"] == "OK" and results["sp cap-ci"] == "DONE"
    assert record_of(serverless)["account_id"] == ACCOUNT and record_of(serverless)["account_id_source"] == "the workspace's host metadata"


# PR-4a-3: the environment's inputs.

QUICKSTART_BLOCKS = ["cp -R config/dev config/$KIT_ENV", "cat > config/$KIT_ENV/kit.yaml <<EOF",
                     "c=config/$KIT_ENV/coding-agent-config.json", "printf '{\\n  \"killed_model_services\": []\\n}\\n' > config/$KIT_ENV/kill-switch.json"]


def quickstart_blocks() -> list[str]:
    """docs/quickstart.md step 2's four bash blocks that make config/<env>/, each found by its first line, which must occur once."""
    text = (REPO / "docs/quickstart.md").read_text()
    blocks = re.findall(r"```bash\n(.*?)```", text, re.DOTALL)
    found = []
    for first in QUICKSTART_BLOCKS:
        matches = [b for b in blocks if b.startswith(first + "\n") or b == first + "\n"]
        assert len(matches) == 1, f"the quickstart has {len(matches)} bash blocks starting {first!r}, not one"
        found.append(matches[0])
    return found


def values_for(ws, trace="kit_catalog.default.unity_gateway_otel_spans") -> dict:
    ids = {n: ws.sps[n][0].application_id for n in bootstrap.SERVICE_PRINCIPALS}
    return {"catalog": CATALOG, "host": "https://ws.example.invalid", "workspace_id": "1234", "account_id": ACCOUNT,
            "warehouse_id": "wh1", "kit_folder": f"/Workspace/Users/{ids['cap-ci']}", "ci": ids["cap-ci"], "probe": ids["cap-probe"],
            "eval": ids["cap-eval"], "trial": ids["cap-trial"], "admin": ADMIN, "developers": "developers", "trace_table": trace}


def test_the_render_is_the_quickstarts_step_2(ws, kit, tmp_path):
    """The notebook's four files equal what the quickstart's own blocks make, run with jq and perl the way an admin runs them."""
    for tool in ("jq", "perl", "bash"):
        assert shutil.which(tool), f"{tool} is needed to run the quickstart's blocks (ops-tests.yml prints its version)"
    for name in bootstrap.SERVICE_PRINCIPALS:
        ws.add_sp(name)
    v = values_for(ws)
    repo = tmp_path / "repo"
    shutil.copytree(kit["release"] / "config/dev", repo / "config/dev")
    env = {"PATH": "/usr/bin:/bin:" + str(Path(shutil.which("jq")).parent), "HOME": str(tmp_path), "KIT_ENV": "prod",
           "KIT_CATALOG": v["catalog"], "KIT_HOST": v["host"], "KIT_WORKSPACE_ID": v["workspace_id"], "KIT_ACCOUNT_ID": v["account_id"],
           "KIT_WAREHOUSE_ID": v["warehouse_id"], "KIT_FOLDER": v["kit_folder"], "CAP_CI_APP_ID": v["ci"], "CAP_PROBE_APP_ID": v["probe"],
           "CAP_EVAL_APP_ID": v["eval"], "CAP_TRIAL_APP_ID": v["trial"], "KIT_ADMIN_EMAIL": v["admin"], "KIT_DEVELOPERS": v["developers"],
           "KIT_TRACE_TABLE": v["trace_table"]}
    for block in quickstart_blocks():
        subprocess.run(["bash", "-eo", "pipefail", "-c", block], cwd=repo, env=env, check=True, capture_output=True, text=True)
    files, changes = bootstrap.render_inputs(kit["release"], v)
    made = repo / "config/prod"
    assert sorted(p.name for p in made.iterdir()) == sorted(bootstrap.INPUT_FILES)
    assert files["kit.yaml"] == (made / "kit.yaml").read_bytes()
    assert json.loads(files["coding-agent-config.json"]) == json.loads((made / "coding-agent-config.json").read_text())
    assert files["kill-switch.json"] == (made / "kill-switch.json").read_bytes()
    assert files["client.json"] == (made / "client.json").read_bytes()
    assert CATALOG in files["coding-agent-config.json"].decode() and "austin_choi" not in files["coding-agent-config.json"].decode()
    assert changes  # dev's own extra service and the default naming it


@pytest.mark.skipif(not real_terraform(), reason="needs Terraform 1.17 on PATH (ops-tests.yml installs the pinned one)")
def test_the_rendered_inputs_give_every_bundle_its_values(ws, kit, tmp_path):
    """bundle-vars, read with the real terraform console the way cap-deploy reads it, finds no problem in a rendered environment."""
    for name in bootstrap.SERVICE_PRINCIPALS:
        ws.add_sp(name)
    files, _ = bootstrap.render_inputs(kit["release"], values_for(ws, trace=""))
    release = tmp_path / "release"
    shutil.copytree(kit["release"], release)
    (release / "config/prod").mkdir()
    for name, data in files.items():
        (release / "config/prod" / name).write_bytes(data)
    env = {"PATH": f"{Path(shutil.which('terraform')).parent}:/usr/bin:/bin", "HOME": str(tmp_path), "TF_IN_AUTOMATION": "1",
           "CHECKPOINT_DISABLE": "1"}
    got = kit["deploy"].module_values(release, "prod", kit["commit"], env, kit["deploy"].run)
    assert got["problems"] == [] and got["target"] == "kit" and got["host"] == "https://ws.example.invalid"
    assert got["vars"]["core"]["ci_application_id"] == ws.sps["cap-ci"][0].application_id


def test_prepare_renders_the_inputs_after_the_admin_confirms_the_changes(ws, kit):
    ready(ws, kit)
    out, results = run(ws, release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert results["stopped"] == "STOP" and "differs from dev's" in out["rows"][-1]["detail"]
    assert "no longer lists" in out["rows"][-1]["detail"] and "default_opus_model" in out["rows"][-1]["detail"]
    folder = inbox(ws) / "config/prod"
    assert not any((folder / n).exists() for n in bootstrap.INPUT_FILES)
    out, results = prepared(ws, kit)
    assert results["config changes"] == "OK" and [results[f"input {n}"] for n in bootstrap.INPUT_FILES] == ["DONE"] * 4
    kit_yaml = (folder / "kit.yaml").read_text()
    assert f'ci_client_id: "{ws.sps["cap-ci"][0].application_id}"' in kit_yaml and 'warehouse_id: "wh1"' in kit_yaml
    assert f'kit_folder: "/Workspace/Users/{ws.sps["cap-ci"][0].application_id}"' in kit_yaml and "trace_table" not in kit_yaml
    assert (folder / "kill-switch.json").read_bytes() == bootstrap.KILL_SWITCH
    assert (folder / "client.json").read_bytes() == (kit["release"] / "config/dev/client.json").read_bytes()
    assert out["inputs"]["sha256"]["kit.yaml"] == bootstrap.sha256(kit_yaml.encode())
    _, results = run(ws, release=kit["anchor"], source=notebook(kit), warehouse="wh1")  # no confirm needed once the config is there
    assert [results[f"input {n}"] for n in bootstrap.INPUT_FILES] == ["ALREADY"] * 4 and "stopped" not in results


def test_an_edited_input_is_kept_not_overwritten(ws, kit):
    prepared(ws, kit)
    edited = inbox(ws) / "config/prod/kit.yaml"
    edited.write_text(edited.read_text().replace('admin_app_name: "cap-admin"', 'admin_app_name: "my-admin"'))
    out, results = prepared(ws, kit)
    assert results["input kit.yaml"] == "KEPT" and 'admin_app_name: "my-admin"' in edited.read_text()
    assert out["inputs"]["sha256"]["kit.yaml"] == bootstrap.sha256(edited.read_bytes())  # what cap-deploy reads, not the render
    assert [results[f"input {n}"] for n in bootstrap.INPUT_FILES[1:]] == ["ALREADY"] * 3


def test_the_trace_table_is_written_only_when_typed(ws, kit):
    ws.tracing = {"enabled": True, "catalog_name": "someone_elses", "schema_name": "traces", "table_name_prefix": "unity_gateway"}
    out, results = prepared(ws, kit)
    row = next(r for r in out["rows"] if r["step"] == "trace table")
    assert row["result"] == "FIX" and "someone_elses.traces.unity_gateway_otel_spans" in row["detail"]
    assert "trace_table" not in (inbox(ws) / "config/prod/kit.yaml").read_text()
    (inbox(ws) / "config/prod/kit.yaml").unlink()
    out, results = prepared(ws, kit, trace_table=f"{CATALOG}.default.unity_gateway_otel_spans")
    assert results["trace table"] == "OK" and results["input kit.yaml"] == "DONE"
    assert f'  trace_table: "{CATALOG}.default.unity_gateway_otel_spans"\n' in (inbox(ws) / "config/prod/kit.yaml").read_text()


@pytest.mark.parametrize("widgets, message", [({"trace_table": "not-a-table"}, "trace_table 'not-a-table'"),
                                              ({"warehouse": "nope"}, "there's no SQL warehouse 'nope'")])
def test_a_bad_input_value_stops_it(ws, kit, widgets, message):
    out, results = prepared(ws, kit, **widgets)
    assert results["stopped"] == "STOP" and message in out["rows"][-1]["detail"]
    assert not (inbox(ws) / "config/prod/kit.yaml").exists()


def test_check_shows_the_inputs_and_writes_none(ws, kit):
    prepared(ws, kit, confirm="")  # identities made; the inputs stop on the confirm
    out, results = run(ws, mode="check", release=kit["anchor"], source=notebook(kit), warehouse="wh1")
    assert [results[f"input {n}"] for n in bootstrap.INPUT_FILES] == ["TODO"] * 4 and results["config changes"] == "INFO"
    assert not (inbox(ws) / "config/prod/kit.yaml").exists()


def test_the_model_filter_is_the_quickstarts_jq_on_every_branch(tmp_path):
    """Dev's config doesn't reach every branch (its Haiku default is already the kit's), so a config that does goes through the
    quickstart's own jq block and through kit_services_only, and the two must agree."""
    assert shutil.which("jq"), "jq is needed to run the quickstart's block"
    c = "kit_catalog.cap_gateway"
    config = {"default_agent": "claude", "enabled_agents": [
        {"agent": "claude", "config": {
            "models": {"model_services": [f"{c}.coding_default", f"{c}.coding_opus", f"{c}.coding_fast", "other.schema.mine",
                                          f"{c}.coding_codex"]},
            "default_models": {"default_opus_model": f"{c}.coding_opus", "default_sonnet_model": f"{c}.coding_default",
                               "default_haiku_model": f"{c}.custom_small", "default_model": "bare_name"}}},
        {"agent": "codex", "config": {"models": {"model_services": []}, "default_models": {}}},
        {"agent": "none"}]}
    repo = tmp_path / "repo"
    (repo / "config/prod").mkdir(parents=True)
    (repo / "config/prod/coding-agent-config.json").write_text(json.dumps(config))
    jq_block = quickstart_blocks()[2]
    subprocess.run(["bash", "-eo", "pipefail", "-c", jq_block], cwd=repo, check=True, capture_output=True, text=True,
                   env={"PATH": "/usr/bin:/bin:" + str(Path(shutil.which("jq")).parent), "KIT_ENV": "prod"})
    ours, changes = bootstrap.kit_services_only(json.loads(json.dumps(config)))
    assert ours == json.loads((repo / "config/prod/coding-agent-config.json").read_text())
    assert ours["enabled_agents"][0]["config"]["default_models"]["default_haiku_model"] == f"{c}.coding_fast"
    assert ours["enabled_agents"][0]["config"]["default_models"]["default_model"] == "coding_default"
    assert len(changes) == 5  # two models dropped, three defaults remapped


def test_the_warehouse_is_typed_never_defaulted(ws, kit):
    out, results = prepared(ws, kit, warehouse="")
    assert results["stopped"] == "STOP" and "type the SQL warehouse" in out["rows"][-1]["detail"]
    assert "Starter (wh1)" in out["rows"][-1]["detail"] and not (inbox(ws) / "config/prod/kit.yaml").exists()


@pytest.mark.parametrize("value", ['a"b', "a\\b", "a\nb", "a\rb", "a\tb", "a\x7fb"])
def test_kit_yaml_refuses_a_quote_a_backslash_or_a_control_character(value):
    v = {k: "x" for k in ("catalog", "host", "workspace_id", "account_id", "warehouse_id", "kit_folder", "ci", "probe", "eval", "trial",
                          "admin", "developers", "trace_table")}
    with pytest.raises(bootstrap.Stop, match="can't go in kit.yaml"):
        bootstrap.kit_yaml({**v, "developers": value})


@pytest.mark.parametrize("config", [
    {"enabled_agents": [{"agent": "x", "config": {"models": {"model_services": ["a.cap_gateway.coding_fast", 7]}}}]},
    {"enabled_agents": [{"agent": "x", "config": {"default_models": {"default_model": None}}}]},
])
def test_a_model_entry_that_isnt_a_name_stops_the_render(config):
    with pytest.raises(bootstrap.Stop, match="isn't"):
        bootstrap.kit_services_only(config)


def test_an_unreadable_tracing_config_is_named_in_the_row(ws, kit):
    out, results = prepared(ws, kit)  # the fake's tracing config doesn't answer
    row = next(r for r in out["rows"] if r["step"] == "trace table")
    assert row["result"] == "FIX" and "the tracing config couldn't be read (NotFound)" in row["detail"]
