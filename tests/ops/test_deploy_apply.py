"""PR-2b-3a: cap-deploy's apply mode (an approved change applied stage by stage, inside its envelope, then the inputs and the record,
last) and approvals-table mode (an older install's approvals table and its grants alone, then its pin). The workspace, the CLI and
Terraform are faked; approvals.check is approvals.py's own (test_approvals.py), replaced here by a recorder of what apply asks it."""
import errno
import hashlib
import json
import os
import traceback
from pathlib import Path
from threading import Barrier
from types import SimpleNamespace

import pytest
import yaml

from test_deploy import JOB, KIT_FOLDER, RECORD_AT, RUN, TABLE_ID, Client, InputFiles, Jobs, Workspace, bundle_plan_json, deploy_run, record
from test_deploy_change import ENV, KIT_YAML, Changing, applied, applied_folder, change_set, draft, prod_values, steps

ID, PLAN_RUN, PLAN_TASK, GROUP = "chg-1", 9001, 9002, "555"
CORE = {"resources.schemas.s": "skip", "resources.jobs.j": "update"}
SHOW = {"resource_changes": [{"address": "databricks_sql_table.t", "change": {"actions": ["create"]}},
                             {"address": "data.databricks_group.admins", "change": {"actions": ["read"]}}],
        "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": []}}}}
PAIRS = {"core": [("resources.jobs.j", "update")], "admin": [], "terraform": [("databricks_sql_table.t", "create")], "telemetry": [],
         "evals": []}
APP = {"name": "cap-admin", "compute_status": {"state": "ACTIVE"}, "app_status": {"state": "RUNNING"},
       "active_deployment": {"status": {"state": "SUCCEEDED"}, "source_code_path": f"{KIT_FOLDER}/.bundle/cap-admin/{ENV}/files/app"}}
APPROVED = {"change_id": ID, "version": 3, "approver": "admin@example.invalid", "approved_at": "2026-11-28T09:00:00+00:00",
            "expires_at": "2026-11-29T09:00:00+00:00"}


@pytest.fixture(autouse=True)
def volumes(kit, tmp_path, monkeypatch):
    """Where cap-deploy sees Unity Catalog volumes: the drafts and the applied inputs (test_deploy_change's, for this module)."""
    monkeypatch.setattr(kit["deploy"], "VOLUMES", tmp_path / "Volumes")
    return tmp_path / "Volumes"


@pytest.fixture
def kit_changes(kit):
    import cap_kit_ops.changes as changes

    return {**kit, "changes": changes}


def apply_values(commit):
    v = prod_values(commit)
    v["vars"]["admin"].update(kit_folder=KIT_FOLDER, environment=ENV)
    v.update(warehouse="wh1", workspace_id="1")
    return v


INSTALLED_KIT = KIT_YAML + "# applied by chg-0\n"  # an earlier apply's kit.yaml: the same values, other bytes than version 0's


class Seeing(Changing):
    """Changing, plus what the release folder holds at each bundle or Terraform command (never a console call): config/<env>/kit.yaml,
    INPUTS (or None) and the files under evals/harbor/envs/<env>/."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.held = []

    def __call__(self, cmd, env, cwd, stdin=""):
        if cmd[:2] == ["databricks", "bundle"] or (cmd[0] == "terraform" and "console" not in cmd):
            kit = Path(cwd).parents[1 if cmd[0] == "databricks" else 2]
            envs = kit / "evals/harbor/envs" / ENV
            self.held.append(((kit / "config" / ENV / "kit.yaml").read_bytes(),
                              (kit / "INPUTS").read_bytes() if (kit / "INPUTS").exists() else None,
                              tuple(sorted(p.relative_to(kit).as_posix() for p in envs.rglob("*") if p.is_file())) if envs.is_dir() else ()))
        return super().__call__(cmd, env, cwd, stdin)


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class Apply:
    """One apply's world: the change drafted on the install's version-0 inputs (or, `installed`, on an earlier apply's), the plan run
    whose envelope the approval signed, the finished and pinned record, and approvals.check's answer."""

    def __init__(self, kit, tmp_path, monkeypatch, *, pairs=PAIRS, record_over=None, approval=True, edits=None, installed=False,
                 base_release=None, kit_yaml=KIT_YAML):
        self.kit, self.tmp_path = kit, tmp_path
        self.files = InputFiles()
        self.config = applied(tmp_path, kit_yaml=kit_yaml)
        drafted_on = self.config
        if installed:
            drafted_on = applied(tmp_path / "installed", kit_yaml=INSTALLED_KIT)
            self.installed, _ = applied_folder(kit, drafted_on)
            record_over = {"inputs_digest": self.installed, **(record_over or {})}
        if base_release:  # an upgrade: drafted on the installed release, for this run's
            record_over = {"release": base_release, **(record_over or {})}
        self.body = change_set(kit, draft(kit, ID), drafted_on, edits if edits is not None else {f"config/{ENV}/client.json": b'{"x": 1}\n'},
                               base_release=base_release)
        self.base = (self.body["base"]["release"], self.body["base"]["inputs"])
        self.tree = (self.body["tree"]["release"], self.body["tree"]["inputs"])
        self.step = kit["deploy"].envelope.envelope(kit["anchor"], self.base, self.tree, pairs)
        self.argv = ["--env", ENV, "--config", str(self.config), "--mode", "apply", "--change-id", ID, "--plan-run", str(PLAN_RUN),
                     "--approvers-group", GROUP, "--job-run", str(RUN)]
        a = kit["deploy"].parse(["--release-zip", str(kit["zip"]), "--release", kit["anchor"], "--env", "dev", *self.argv])
        self.jobs = Jobs(a)
        self.plan_run()
        self.workspace = Workspace({RECORD_AT: record(kit, **{"environment": ENV, "status": "finished",
                                                              "finished_at": "2026-11-27T00:00:00Z", **(record_over or {})})})
        self.asked = []
        answer = (APPROVED, []) if approval else (None, [f"no approval of {ID} for {ENV} in cap_obs.change_approvals_v1"])

        def check(client, warehouse, catalog, pinned, group_id, expected, now=None):
            self.asked.append({"warehouse": warehouse, "catalog": catalog, "pinned": pinned, "group": group_id, **expected})
            return answer

        monkeypatch.setattr(kit["deploy"].approvals, "check", check)

    def plan_run(self, *, job_id=JOB, state="TERMINATED", code="SUCCESS", params=None, tasks=None, logs=None, truncated=False):
        self.jobs.runs[PLAN_RUN] = {"run_id": PLAN_RUN, "job_id": job_id, "status": {"state": state, "termination_details": {"code": code}},
                                    "job_parameters": params if params is not None else [{"name": "mode", "value": "plan"},
                                                                                         {"name": "change", "value": ID}],
                                    "tasks": tasks if tasks is not None else [{"run_id": PLAN_TASK}]}
        start = {"step": "start", "t": 0.1, "release": self.kit["anchor"], "env": ENV, "mode": "plan"}
        lines = logs if logs is not None else [json.dumps(start), "a line of the CLI's", json.dumps({"step": "envelope", "t": 9, **self.step})]
        self.jobs.outputs[PLAN_TASK] = {"logs": "\n".join(lines), **({"logs_truncated": True} if truncated else {})}

    def runner(self, core=None, show=None, tf_plans=(2, 0), applies=(0,), cls=None, **kw):
        return (cls or Seeing)(apply_values(self.kit["commit"]), app=APP, show=show or SHOW, tf_plans=list(tf_plans), applies=list(applies),
                      plans={"core": core or [bundle_plan_json(CORE), bundle_plan_json({k: "skip" for k in CORE})]}, **kw)

    def run(self, runner=None, extra=(), api=None):
        client = Client(workspace=self.workspace)
        client.files = self.files
        client.api_client.jobs = self.jobs
        if api:  # the permissions API's answers, set by a test
            api(client.api_client)
        (self.tmp_path / "w").mkdir(exist_ok=True)
        rc, runner, client = deploy_run(self.kit, self.kit_tools, *self.argv, *extra, runner=runner or self.runner(), client=client,
                                        work_root=self.tmp_path / "w")
        return rc, runner, client

    def record(self) -> dict:
        return json.loads(self.workspace.files[RECORD_AT])

    def inputs(self):
        return self.kit["deploy"].VOLUMES / "c" / "cap_ops" / "inputs" / ENV / self.tree[1]


@pytest.fixture
def world(kit_changes, tools, tmp_path, monkeypatch):
    def make(**kw):
        w = Apply(kit_changes, tmp_path, monkeypatch, **kw)
        w.kit_tools = tools
        return w
    return make


def deployed(runner):
    return [c for c in runner.calls if c["cmd"][:3] == ["databricks", "bundle", "deploy"]]


def applied_tf(runner):
    return [c for c in runner.calls if c["cmd"][:2] == ["terraform", "apply"]]


# ---- an approved change, applied ----

def test_an_approved_change_is_applied_inside_its_envelope_then_the_inputs_then_the_record(world, capsys):
    w = world()
    rc, runner, client = w.run()
    out = capsys.readouterr().out
    assert rc == 0, out
    [checked] = w.asked
    assert checked == {"warehouse": "wh1", "catalog": "c", "pinned": TABLE_ID, "group": GROUP, "change_id": ID, "env": ENV,
                       "base_release": w.base[0], "base_inputs": w.base[1], "tree_release": w.tree[0], "tree_inputs": w.tree[1],
                       "envelope_sha256": w.step["sha256"]}
    assert [c["cwd"].name for c in deployed(runner)] == ["core"] and len(applied_tf(runner)) == 1
    tree = w.kit["deploy"].inputs_folder(w.inputs(), w.tree[1], ENV)
    assert tree[f"config/{ENV}/client.json"] == ("100644", b'{"x": 1}\n')
    after = w.record()
    assert after["release"] == w.kit["anchor"] and after["inputs_digest"] == w.tree[1] and after["applied_change"] == ID
    assert after["applied_at"] and after["approvals_table_id"] == TABLE_ID and after["status"] == "finished"
    [approved] = steps(out, "approved_plan")
    assert approved["run"] == PLAN_RUN and approved["sha256"] == w.step["sha256"]
    assert out.index('"step": "approval"') < out.index('"step": "core_validate"')  # every check before any stage
    assert out.index('"step": "inputs"') < out.rindex('"step": "install_record"')  # the record last


def test_apply_is_the_command_centers_and_never_reads_the_jobs_acl(world, capsys):
    """M7: apply runs beside cap-admin's CAN_MANAGE_RUN, and a repaired apply run isn't refused by the guarded modes' rules."""
    w = world()
    w.jobs.acl = [{"user_name": "admin@example.invalid", "all_permissions": [{"permission_level": "IS_OWNER", "inherited": False}]},
                  {"service_principal_name": "app-sp", "all_permissions": [{"permission_level": "CAN_MANAGE_RUN", "inherited": False}]}]
    w.jobs.runs[RUN]["repair_history"] = [{"type": "ORIGINAL"}, {"type": "REPAIR", "id": 1}]
    rc, _, client = w.run()
    assert rc == 0, capsys.readouterr().out
    assert not any(path.startswith("/api/2.0/permissions/jobs/") for _, path, _ in client.api_client.jobs.calls)


def test_a_change_already_applied_does_nothing(world, capsys):
    w = world(record_over={"applied_change": ID, "applied_at": "2026-11-28T10:00:00Z"})
    rc, runner, _ = w.run()
    assert rc == 0 and deployed(runner) == [] and not applied_tf(runner) and w.asked == []
    assert steps(capsys.readouterr().out, "done")[0]["already_applied"] == ID


@pytest.mark.parametrize("over, says", [
    ({"approvals_table_id": None}, "pins no approvals table: run the bootstrap notebook's approvals-table first"),
    ({"status": "started", "finished_at": None}, "works on a finished install"),
    ({"environment": "dev"}, "works on a finished install"),
    ({"environment": "dev", "inputs_digest": "a" * 64}, "works on a finished install"),  # another environment's inputs never read
])
def test_apply_needs_a_finished_pinned_install(world, over, says):
    w = world(record_over=over)
    with pytest.raises(SystemExit, match=says):
        w.run()


def test_no_approval_stops_the_run_before_any_stage(world):
    w = world(approval=False)
    with pytest.raises(SystemExit, match="no approval of this plan counts: no approval of chg-1"):
        rc, runner, _ = w.run()


def test_an_approval_that_cant_be_read_is_refused_by_its_class(world, monkeypatch):
    w = world()

    def broken(*args, **kwargs):
        raise RuntimeError("a statement's text that must not be shown")

    monkeypatch.setattr(w.kit["deploy"].approvals, "check", broken)
    with pytest.raises(SystemExit) as refused:
        w.run()
    assert "can't be read as cap-ci (RuntimeError)" in str(refused.value) and "statement's text" not in str(refused.value)


# ---- the plan run, checked before its envelope is read ----

@pytest.mark.parametrize("bend, says", [
    (dict(job_id=78), "isn't a run of cap-deploy-prod"),
    (dict(state="RUNNING", code=None), "is RUNNING, not TERMINATED SUCCESS"),
    (dict(code="FAILED"), "is TERMINATED FAILED"),
    (dict(params=[{"name": "mode", "value": "apply"}, {"name": "change", "value": ID}]), "ran mode 'apply'"),
    (dict(params=[{"name": "mode", "value": "plan"}, {"name": "change", "value": "other"}]), "for change 'other'"),
    (dict(tasks=[]), "has 0 tasks"),
    (dict(tasks=[{"run_id": PLAN_TASK}, {"run_id": PLAN_TASK + 1}]), "has 2 tasks"),
    (dict(tasks=[{}]), "has 1 tasks, not cap-deploy's one"),
    (dict(truncated=True), "cut short"),
    (dict(logs=[json.dumps({"step": "start", "release": "f" * 64, "mode": "plan"})]), "didn't plan on this release"),
    (dict(logs=[json.dumps({"step": "start", "release": "RELEASE", "mode": "bootstrap"})]), "didn't plan on this release"),
    (dict(logs=[json.dumps({"step": "start", "release": "RELEASE", "mode": "plan"})]), "printed 0 envelopes"),
    (dict(logs=[json.dumps({"step": "start", "release": "RELEASE", "mode": "plan"}), json.dumps({"step": "envelope"}),
                json.dumps({"step": "envelope"})]), "printed 2 envelopes"),
])
def test_a_plan_run_that_isnt_the_approved_one_is_refused(world, bend, says):
    w = world()
    if "logs" in bend:
        bend["logs"] = [line.replace("RELEASE", w.kit["anchor"]) for line in bend["logs"]]
    w.plan_run(**bend)
    with pytest.raises(SystemExit, match=says):
        w.run()
    assert w.asked == []  # no approval read before the plan run passed


@pytest.mark.parametrize("pairs, tamper, says", [
    ({"core": [("resources.jobs.j", "update")]}, None, "not every stage"),
    ({**PAIRS, "terraform": [("databricks_sql_table.change_approvals", "update")]}, None, "create-only"),
    (PAIRS, lambda s: s["stages"]["core"].append("delete resources.schemas.s"), "isn't the hash of what it lists"),
    (PAIRS, lambda s: s.update(tree=[s["release"], "0" * 64]), "isn't the hash of what it lists"),
])
def test_an_envelope_that_cant_be_applied_is_refused(world, pairs, tamper, says):
    w = world(pairs=pairs)
    if tamper:
        tamper(w.step)
        w.plan_run()
    with pytest.raises(SystemExit, match=says):
        w.run()


def test_an_envelope_for_another_base_or_tree_is_refused(world):
    w = world()
    w.step = w.kit["deploy"].envelope.envelope(w.kit["anchor"], w.base, (w.tree[0], "0" * 64), PAIRS)
    w.plan_run()
    with pytest.raises(SystemExit, match="release, base or tree isn't this apply's"):
        w.run()


# ---- each stage inside the envelope ----

def test_a_bundle_plan_beyond_the_envelope_stops_before_that_stage_writes(world):
    w = world()
    runner = w.runner(core=[bundle_plan_json({**CORE, "resources.volumes.v": "delete"})])
    with pytest.raises(SystemExit, match="core: the plan goes beyond the approved envelope: delete resources.volumes.v"):
        w.run(runner)
    assert deployed(runner) == [] and json.loads(w.workspace.files[RECORD_AT])["status"] == "finished"
    assert not w.inputs().exists()


def test_a_terraform_plan_beyond_the_envelope_stops_before_it_applies(world):
    w = world()
    show = {**SHOW, "resource_changes": SHOW["resource_changes"] + [{"address": "databricks_grant.g", "change": {"actions": ["update"]}}]}
    runner = w.runner(show=show)
    with pytest.raises(SystemExit, match="terraform: the plan goes beyond the approved envelope: update databricks_grant.g"):
        w.run(runner)
    assert applied_tf(runner) == [] and not w.inputs().exists() and "applied_change" not in w.record()


def test_an_approved_update_or_delete_is_applied(world):
    pairs = {**PAIRS, "terraform": [("databricks_grant.g", "delete"), ("databricks_sql_table.t", "update")]}
    w = world(pairs=pairs)
    show = {**SHOW, "resource_changes": [{"address": "databricks_sql_table.t", "change": {"actions": ["update"]}},
                                         {"address": "databricks_grant.g", "change": {"actions": ["delete"]}}]}
    rc, runner, _ = w.run(w.runner(show=show))
    assert rc == 0 and len(applied_tf(runner)) == 1 and w.record()["applied_change"] == ID


def test_a_stage_that_applied_already_plans_less_and_goes_on(world):
    """A re-run within 24 h after a failed stage: what applied plans as nothing, which is inside the envelope."""
    w = world()
    rc, runner, _ = w.run(w.runner(core=[bundle_plan_json({k: "skip" for k in CORE})], show={**SHOW, "resource_changes": []},
                                   tf_plans=(0, 0)))
    assert rc == 0 and deployed(runner) == [] and applied_tf(runner) == []


# ---- the inputs and the record ----

def test_large_inputs_are_created_in_place_with_the_manifest_last(kit_changes, volumes, monkeypatch):
    deploy, changes = kit_changes["deploy"], kit_changes["changes"]
    tree = {f"config/{ENV}/{name}": ("100644", b"{}\n") for name in changes.REQUIRED}
    tree.update({f"evals/harbor/tasks/task-{i % 348}/file-{i}": ("100755", str(i).encode()) for i in range(729)})
    digest = changes.digest(tree)
    folder = volumes / "c" / "cap_ops" / "inputs" / ENV / digest
    files = InputFiles()
    upload = files.upload
    first_batch = {folder / p for p in sorted(tree)[:5]}
    workers = Barrier(5, timeout=5)

    def concurrent_upload(file_path, contents, *, overwrite):
        if Path(file_path) in first_batch:
            workers.wait()
        upload(file_path, contents, overwrite=overwrite)

    def no_rename(*args, **kwargs):
        pytest.fail("recursive volume rename fails with E2BIG")

    files.upload = concurrent_upload
    monkeypatch.setattr(os, "rename", no_rename)
    monkeypatch.setattr(os, "replace", no_rename)
    assert deploy.write_inputs("c", ENV, tree, str(RUN), client=SimpleNamespace(files=files)) == digest
    assert len(tree) == 733 and len(files.calls) == 734 and sum(p.is_dir() for p in folder.rglob("*")) >= 353
    checked = {count for path, count in files.checks if path == str(folder / "INPUTS")}
    assert checked >= {*range(0, len(tree), 5), len(tree)}  # before each batch and publication
    assert set(files.calls[:-1]) == {folder / path for path in tree}
    assert files.calls[-1] == folder / "INPUTS" and files.calls[-1].read_bytes() == changes.manifest(tree)
    assert deploy.inputs_folder(folder, digest, ENV) == tree


@pytest.mark.parametrize("partial", [False, True], ids=["empty", "incomplete"])
@pytest.mark.parametrize("metadata", ["published", "unreadable"])
def test_mount_missing_manifest_does_not_authorize_writes(kit_changes, volumes, partial, metadata):
    from databricks.sdk.errors import PermissionDenied

    deploy, changes = kit_changes["deploy"], kit_changes["changes"]
    tree = {f"config/{ENV}/{name}": ("100644", b"{}\n") for name in changes.REQUIRED}
    folder = volumes / "c" / "cap_ops" / "inputs" / ENV / changes.digest(tree)
    folder.mkdir(parents=True)
    existing = folder / "config" / ENV / "client.json"
    if partial:
        existing.parent.mkdir(parents=True)
        existing.write_bytes(b"{}\n")
    files = InputFiles()
    checked = []

    def get_metadata(file_path: str):
        checked.append(file_path)
        if metadata == "unreadable":
            raise PermissionDenied("metadata unavailable")
        return SimpleNamespace(content_length=len(changes.manifest(tree)))

    files.get_metadata = get_metadata
    with pytest.raises(SystemExit):
        deploy.write_inputs("c", ENV, tree, str(RUN), client=SimpleNamespace(files=files))
    assert str(folder / "INPUTS") in checked and not files.calls
    assert {p for p in folder.rglob("*") if p.is_file()} == ({existing} if partial else set())
    if partial:
        assert existing.read_bytes() == b"{}\n"


@pytest.mark.parametrize("operation", ["stat", "read_bytes"])
def test_listed_payload_temporarily_missing_on_mount_is_rechecked(kit_changes, volumes, monkeypatch, operation):
    deploy, changes = kit_changes["deploy"], kit_changes["changes"]
    tree = {f"config/{ENV}/{name}": ("100644", b"{}\n") for name in changes.REQUIRED}
    digest = changes.digest(tree)
    folder = volumes / "c" / "cap_ops" / "inputs" / ENV / digest
    target = folder / "config" / ENV / "client.json"
    files = InputFiles()
    original = getattr(Path, operation)
    missed = False

    def lagging(path, *args, **kwargs):
        nonlocal missed
        if path == target and target in files.calls and not missed and kwargs.get("follow_symlinks", True):
            missed = True
            raise FileNotFoundError(errno.ENOENT, "temporarily missing", str(target))
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, operation, lagging)
    assert deploy.write_inputs("c", ENV, tree, str(RUN), client=SimpleNamespace(files=files)) == digest
    assert missed and files.calls.count(target) == 1 and files.calls[-1] == folder / "INPUTS"
    assert deploy.inputs_folder(folder, digest, ENV) == tree


@pytest.mark.parametrize("fault, created", [("before", 3), ("after", 4), ("lost_manifest_ack", 5)])
def test_retry_after_interrupted_apply_only_creates_missing_inputs(world, capsys, fault, created):
    w = world(installed=True)
    before = w.workspace.files[RECORD_AT]
    old = w.inputs().with_name(w.installed)
    read = w.kit["deploy"].inputs_folder
    installed = read(old, w.installed, ENV)
    manifest = w.inputs() / "INPUTS"
    target = manifest if fault == "lost_manifest_ack" else w.inputs() / "config" / ENV / "client.json"
    upload = w.files.upload

    def interrupt(file_path, contents, *, overwrite):
        if Path(file_path) != target or fault != "before":
            upload(file_path, contents, overwrite=overwrite)
        if Path(file_path) == target:
            raise RuntimeError("private upload response body")

    w.files.upload = interrupt
    with pytest.raises(SystemExit) as refused:
        w.run()
    out, err = capsys.readouterr()
    assert "RuntimeError" in str(refused.value) and "Retry" in str(refused.value)
    assert "private upload response body" not in "".join(traceback.format_exception(refused.value)) + out + err
    assert w.workspace.files[RECORD_AT] == before and not w.workspace.writes
    assert len(w.files.calls) == created
    assert manifest.exists() == (fault == "lost_manifest_ack")
    assert read(old, w.installed, ENV) == installed

    w.files.upload = upload
    rc, _, _ = w.run(w.runner(core=[bundle_plan_json({k: "skip" for k in CORE})], show={**SHOW, "resource_changes": []},
                             tf_plans=(0, 0)))
    assert rc == 0 and len(w.asked) == 2 and w.asked[0] == w.asked[1]
    tree = read(w.inputs(), w.tree[1], ENV)
    assert w.files.calls[-1] == manifest and len(w.files.calls) == len(tree) + 1
    assert set(w.files.calls[:-1]) == {w.inputs() / path for path in tree}
    [result] = steps(capsys.readouterr().out, "inputs")
    if fault == "lost_manifest_ack":
        assert result["reused"] is True and result["written"] is False
    else:
        assert result["resumed"] == created
    assert w.record()["inputs_digest"] == w.tree[1] and w.record()["applied_change"] == ID
    assert read(old, w.installed, ENV) == installed


@pytest.mark.parametrize("corrupt", ["client.json", "INPUTS"])
def test_bad_upload_readback_stops_before_publication(world, corrupt):
    w = world(installed=True)
    before = w.workspace.files[RECORD_AT]
    upload = w.files.upload

    def corrupt_upload(file_path, contents, *, overwrite):
        upload(file_path, contents, overwrite=overwrite)
        path = Path(file_path)
        if path.name == corrupt:
            path.write_bytes(b"!" + path.read_bytes()[1:])

    w.files.upload = corrupt_upload
    with pytest.raises(SystemExit):
        w.run()
    assert any(p.name == corrupt for p in w.files.calls)
    if corrupt != "INPUTS":
        assert w.inputs() / "INPUTS" not in w.files.calls
    assert w.workspace.files[RECORD_AT] == before and not w.workspace.writes


@pytest.mark.parametrize("obstacle", ["conflict", "extra", "empty_dir", "file_link", "dir_link", "manifest_link", "sealed"])
def test_unsafe_incomplete_inputs_are_refused_before_upload(kit_changes, volumes, tmp_path, obstacle):
    deploy, changes = kit_changes["deploy"], kit_changes["changes"]
    tree = {f"config/{ENV}/{name}": ("100644", b"{}\n") for name in changes.REQUIRED}
    folder = volumes / "c" / "cap_ops" / "inputs" / ENV / changes.digest(tree)
    config = folder / "config" / ENV
    config.mkdir(parents=True)
    if obstacle == "dir_link":
        config.rmdir()
        config.symlink_to(applied(tmp_path), target_is_directory=True)
    elif obstacle == "conflict":
        (config / "kit.yaml").write_bytes(b"[]\n")
    elif obstacle == "extra":
        (config / "extra").write_bytes(b"")
    elif obstacle == "empty_dir":
        (config / "extra").mkdir()
    elif obstacle == "file_link":
        (config / "client.json").symlink_to(applied(tmp_path) / "client.json")
    elif obstacle == "manifest_link":
        (folder / "INPUTS").symlink_to(tmp_path / "missing")
    else:
        (folder / "INPUTS").write_bytes(changes.manifest(tree))  # never repair a published tree
    files = InputFiles()
    with pytest.raises(SystemExit):
        deploy.write_inputs("c", ENV, tree, str(RUN), client=SimpleNamespace(files=files))
    assert files.calls == []


def test_inputs_already_written_are_reused(world, capsys):
    w = world()
    rc, _, _ = w.run()
    assert rc == 0
    w.workspace.files[RECORD_AT] = record(w.kit, environment=ENV, status="finished", finished_at="2026-11-27T00:00:00Z")  # as before
    rc, _, _ = w.run()
    assert rc == 0 and steps(capsys.readouterr().out, "inputs")[-1]["reused"] is True


def test_a_folder_of_the_digest_that_holds_something_else_stops_the_run_before_the_record(world):
    w = world()
    w.inputs().mkdir(parents=True)
    (w.inputs() / "INPUTS").write_text("not it\n")
    with pytest.raises(SystemExit):
        w.run()
    assert "applied_change" not in w.record()


def test_a_record_that_changed_during_the_apply_isnt_written(world, capsys):
    w = world()
    seen = {"n": 0}
    export = w.workspace.export

    def changing(path, format=None):
        seen["n"] += 1
        if seen["n"] > 1:  # after the one read before the stages (PR-2b-3a-2: main reads the record once)
            w.workspace.files[RECORD_AT] = record(w.kit, environment=ENV, status="finished", release="f" * 64)
        return export(path, format)

    w.workspace.export = changing
    rc, _, _ = w.run()
    assert rc == 1 and steps(capsys.readouterr().out, "done")[-1]["failed"] == "install_record"
    assert "applied_change" not in w.record()


# ---- the arguments ----

@pytest.mark.parametrize("drop, says", [
    ("--plan-run", "it needs --plan-run"), ("--approvers-group", "it needs --approvers-group"), ("--change-id", "it needs --change-id"),
])
def test_apply_needs_its_parameters(world, drop, says):
    w = world()
    i = w.argv.index(drop)
    del w.argv[i:i + 2]
    with pytest.raises(SystemExit, match=says):
        w.run()


@pytest.mark.parametrize("flag, value, says", [
    ("--change-id", "../x", "isn't a change set's id"), ("--change-id", "a/b", "isn't a change set's id"),
    ("--plan-run", "9x", "isn't a run ID"), ("--plan-run", "٩", "isn't a run ID"),
    ("--approvers-group", "cap-approvers-1-prod", "isn't a SCIM ID"),
])
def test_a_parameter_that_isnt_its_kind_is_refused_before_any_path(world, flag, value, says):
    w = world()
    w.argv[w.argv.index(flag) + 1] = value
    with pytest.raises(SystemExit, match=says):
        w.run()


def test_a_job_whose_spec_names_another_approvers_group_is_refused(world):
    w = world()
    params = w.jobs.job["settings"]["tasks"][0]["python_wheel_task"]["parameters"]
    params[params.index("--approvers-group") + 1] = "666"
    with pytest.raises(SystemExit, match="spec names"):
        w.run()


def test_a_run_whose_parameters_arent_the_processes_is_refused(world):
    w = world()
    for q in w.jobs.runs[RUN]["job_parameters"]:
        if q["name"] == "plan_run":
            q["value"] = "1"
    with pytest.raises(SystemExit, match="parameters are"):
        w.run()


def test_apply_runs_only_as_a_run_of_the_job(world):
    w = world()
    i = w.argv.index("--job-run")
    del w.argv[i:i + 2]
    with pytest.raises(SystemExit, match="runs only as a run of the Job"):
        w.run()


def test_a_path_change_beside_an_id_is_refused(world, tmp_path):
    w = world()
    with pytest.raises(SystemExit, match="--change or --change-id, not both"):
        w.run(extra=("--change", str(tmp_path)))


def test_a_plan_run_belongs_to_apply(kit_changes, tools, tmp_path):
    with pytest.raises(SystemExit, match="--plan-run belongs to --mode apply"):
        deploy_run(kit_changes, tools, "--plan-run", "1", work_root=tmp_path)


# ---- approvals-table mode ----

TABLE_SHOW = {"resource_changes": [{"address": a, "change": {"actions": ["create"]}} for a in
                                   ("databricks_sql_table.change_approvals", "databricks_grant.change_approvals",
                                    "databricks_grant.approvers_obs[0]")], "planned_values": {"outputs": {}}}


class Table:
    def __init__(self, kit, tools, tmp_path, monkeypatch, *, record_over=None, problems=()):
        self.kit, self.tools, self.tmp_path = kit, tools, tmp_path
        self.config = applied(tmp_path)
        self.argv = ["--env", ENV, "--config", str(self.config), "--mode", "approvals-table", "--approvers-group", GROUP,
                     "--job-run", str(RUN)]
        a = kit["deploy"].parse(["--release-zip", str(kit["zip"]), "--release", kit["anchor"], "--env", "dev", *self.argv])
        self.jobs = Jobs(a)
        over = {"approvals_table_id": None, "release": "e" * 64, **(record_over or {})}
        self.workspace = Workspace({RECORD_AT: record(kit, environment=ENV, status="finished", finished_at="2026-11-27T00:00:00Z", **over)})
        approvals = kit["deploy"].approvals
        monkeypatch.setattr(approvals, "read_table", lambda client, warehouse, catalog: (TABLE_ID, {}, [{"version": "0"}]))
        monkeypatch.setattr(approvals, "table_problems", lambda table_id, properties, pinned: list(problems))
        monkeypatch.setattr(approvals, "history_problems", lambda history, pinned: [])

    def run(self, show=None, tf_plans=(2, 0)):
        client = Client(workspace=self.workspace)
        client.api_client.jobs = self.jobs
        client.api_client.held.pop(f"cap-approvers-1-{ENV}", None)
        (self.tmp_path / "w").mkdir(exist_ok=True)
        runner = Seeing(apply_values(self.kit["commit"]), show=show or TABLE_SHOW, tf_plans=list(tf_plans), applies=[0])
        return deploy_run(self.kit, self.tools, *self.argv, runner=runner, client=client, work_root=self.tmp_path / "w")


@pytest.fixture
def table(kit_changes, tools, tmp_path, monkeypatch):
    return lambda **kw: Table(kit_changes, tools, tmp_path, monkeypatch, **kw)


def test_approvals_table_creates_only_the_table_and_its_grants_then_pins_it(table):
    t = table()
    rc, runner, client = t.run()
    assert rc == 0
    plans = [c["cmd"] for c in runner.calls if c["cmd"][:2] == ["terraform", "plan"]]
    assert plans and all({"-target=databricks_sql_table.change_approvals", "-target=databricks_grant.change_approvals",
                          "-target=databricks_grant.approvers_obs"} <= set(cmd) for cmd in plans)
    after = json.loads(t.workspace.files[RECORD_AT])
    assert after["approvals_table_id"] == TABLE_ID and after["release"] == "e" * 64  # the release stays the installed one
    assert client.api_client.patches() == [{"changes": [{"principal": f"cap-approvers-1-{ENV}", "add": ["USE_CATALOG"]}]}]


@pytest.mark.parametrize("extra, says", [
    ({"address": "databricks_grant.other", "change": {"actions": ["create"]}}, "create databricks_grant.other"),
    ({"address": "databricks_sql_table.harbor_trials", "change": {"actions": ["update"]}}, "update databricks_sql_table.harbor_trials"),
])
def test_approvals_table_refuses_anything_more(table, extra, says):
    t = table()
    with pytest.raises(SystemExit, match=f"creates only the approvals table and its two grants, and this plan holds: {says}"):
        t.run(show={**TABLE_SHOW, "resource_changes": TABLE_SHOW["resource_changes"] + [extra]})


def test_approvals_table_refuses_an_update_of_the_table_itself(table):
    t = table()
    show = {**TABLE_SHOW, "resource_changes": [{"address": "databricks_sql_table.change_approvals", "change": {"actions": ["update"]}}]}
    with pytest.raises(SystemExit, match="approvals-table creates only the approvals table and its two grants, and this plan holds: "
                                         "update databricks_sql_table.change_approvals"):
        t.run(show=show)


def test_approvals_table_on_a_pinned_install_does_nothing(table, capsys):
    t = table(record_over={"approvals_table_id": TABLE_ID})
    rc, runner, _ = t.run()
    assert rc == 0 and not [c for c in runner.calls if c["cmd"][0] == "terraform" and "console" not in c["cmd"]]
    assert steps(capsys.readouterr().out, "done")[0]["already_pinned"] == TABLE_ID


def test_approvals_table_refuses_a_table_the_checks_wouldnt_accept(table):
    t = table(problems=["cap_obs.change_approvals_v1 has delta.appendOnly = None, not 'true'"])
    with pytest.raises(SystemExit, match="isn't a table approvals can be checked against: .*delta.appendOnly"):
        t.run()
    assert "approvals_table_id" not in json.loads(t.workspace.files[RECORD_AT])


def test_a_bootstrap_never_moves_a_pin_to_another_table(kit, tools, tmp_path):
    from test_deploy import boot

    ws = Workspace({RECORD_AT: record(kit, approvals_table_id="ffffffff-1111-4222-8333-444455556666")})
    with pytest.raises(SystemExit, match="re-pinned by a person, with the bootstrap notebook's repin"):
        boot(kit, tools, tmp_path, ws)


def test_apply_runs_every_stage(world):
    w = world()
    with pytest.raises(SystemExit, match="--mode apply runs every stage"):
        w.run(extra=("--stages", "core"))


def test_approvals_table_takes_no_stages(table):
    t = table()
    t.argv += ["--stages", "terraform"]
    with pytest.raises(SystemExit, match="--mode approvals-table runs Terraform alone"):
        t.run()


# ---- the installed inputs, in every mode (PR-2b-3a-2) ----
# After a first apply, --config's folder is version 0, stale. With the record's inputs_digest every mode reads the applied folder
# instead: the values (warehouse, identity) from its kit.yaml, and, without a change, every stage from its whole tree and INPUTS.

def installed_world(kit, tmp_path, extra=None):
    """Version 0 in --config, and an earlier apply's folder in cap_ops.inputs whose kit.yaml differs from it."""
    later = applied(tmp_path / "installed", kit_yaml=INSTALLED_KIT)
    digest, tree = applied_folder(kit, later, extra)
    return applied(tmp_path), digest, tree


SUITE = f"evals/harbor/envs/{ENV}/suites/own.yaml"


def test_a_plan_without_a_change_plans_the_installed_inputs(kit_changes, tools, tmp_path, capsys):
    kit = kit_changes
    config, digest, tree = installed_world(kit, tmp_path, {SUITE: b"tasks: []\n"})
    ws = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", inputs_digest=digest)})
    (tmp_path / "w").mkdir()
    rc, runner, _ = deploy_run(kit, tools, "--env", ENV, "--config", str(config), runner=Seeing(prod_values(kit["commit"])),
                               client=Client(workspace=ws), work_root=tmp_path / "w")
    assert rc == 0
    assert runner.held and set(runner.held) == {(INSTALLED_KIT.encode(), kit["changes"].manifest(tree), (SUITE,))}
    assert runner.views[-1]["kit.yaml"] == sha(INSTALLED_KIT.encode())  # the values checked are the applied kit.yaml's
    [step] = steps(capsys.readouterr().out, "applied_inputs")
    assert step["inputs_digest"] == digest and step["files"] == len(tree)


def test_version_0_plans_config(kit_changes, tools, tmp_path, capsys):
    kit = kit_changes
    config, _, _ = installed_world(kit, tmp_path)
    ws = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished")})
    (tmp_path / "w").mkdir()
    rc, runner, _ = deploy_run(kit, tools, "--env", ENV, "--config", str(config), runner=Seeing(prod_values(kit["commit"])),
                               client=Client(workspace=ws), work_root=tmp_path / "w")
    assert rc == 0 and set(runner.held) == {((config / "kit.yaml").read_bytes(), None, ())}
    assert steps(capsys.readouterr().out, "applied_inputs") == []


def test_a_plan_beside_another_environments_record_is_refused(kit_changes, tools, tmp_path):
    kit = kit_changes
    config, digest, _ = installed_world(kit, tmp_path)
    ws = Workspace(files={RECORD_AT: record(kit, environment="dev", status="finished", inputs_digest=digest)})
    (tmp_path / "w").mkdir()
    with pytest.raises(SystemExit, match="records environment dev's install, and this run is --env prod: one kit folder holds one"):
        deploy_run(kit, tools, "--env", ENV, "--config", str(config), runner=Seeing(prod_values(kit["commit"])),
                   client=Client(workspace=ws), work_root=tmp_path / "w")


def test_a_change_is_checked_with_the_installed_kit_yaml_before_its_own(kit_changes, tools, tmp_path):
    from test_deploy_change import plan

    kit = kit_changes
    config, digest, tree = installed_world(kit, tmp_path)
    folder = draft(kit, "chg")
    change_set(kit, folder, applied(tmp_path / "drafted", kit_yaml=INSTALLED_KIT), {f"config/{ENV}/client.json": b"{}\n\n"})
    ws = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", inputs_digest=digest)})
    rc, runner, _ = plan(kit, tools, tmp_path, config=config, workspace=ws, folder=folder, runner=Seeing(prod_values(kit["commit"])))
    assert rc == 0
    located, checked, changed = (v["kit.yaml"] for v in runner.views)  # version 0 finds the record; the rest are applied
    assert located == sha((config / "kit.yaml").read_bytes()) and checked == changed == sha(INSTALLED_KIT.encode())
    new = {**tree, f"config/{ENV}/client.json": ("100644", b"{}\n\n")}
    assert set(runner.held) == {(INSTALLED_KIT.encode(), kit["changes"].manifest(new), ())}


def test_an_apply_on_applied_inputs_reads_its_values_from_them(world):
    w = world(installed=True)
    rc, runner, _ = w.run()
    assert rc == 0
    assert [v["kit.yaml"] for v in runner.views][1:] == [sha(INSTALLED_KIT.encode())] * 2  # the warehouse and identity checked on them
    assert w.body["base"]["inputs"] == w.installed and w.record()["inputs_digest"] == w.tree[1]


def test_a_removal_after_an_apply_removes_with_the_installed_inputs(kit_changes, tools, tmp_path):
    from test_deploy import CORE_INSTALLED, DESTROY, IN_STATE, prod_record, removal, remove_values

    kit = kit_changes
    _, digest, tree = installed_world(kit, tmp_path / "x", {SUITE: b"tasks: []\n"})
    runner = Seeing(remove_values(kit["commit"]), plans={"core": [bundle_plan_json(CORE_INSTALLED)]}, state=IN_STATE, shows=[DESTROY],
                    tf_plans=[2])
    client = Client(workspace=Workspace({RECORD_AT: prod_record(kit, status="finished", inputs_digest=digest)}))
    rc, runner, _ = removal(kit, tools, tmp_path, runner=runner, client=client)
    assert rc == 0 and runner.held
    assert set(runner.held) == {(INSTALLED_KIT.encode(), kit["changes"].manifest(tree), (SUITE,))}


def test_approvals_table_runs_terraform_on_the_installed_inputs(table, kit_changes, tmp_path):
    t = table()
    _, digest, tree = installed_world(kit_changes, tmp_path / "x")
    t.workspace.files[RECORD_AT] = record(kit_changes, environment=ENV, status="finished", approvals_table_id=None, release="e" * 64,
                                          inputs_digest=digest)
    rc, runner, _ = t.run()
    assert rc == 0 and runner.held and set(runner.held) == {(INSTALLED_KIT.encode(), kit_changes["changes"].manifest(tree), ())}


def test_a_bootstrap_after_an_apply_plans_the_installed_inputs(kit_changes, tools, tmp_path):
    from test_deploy import tf_show

    kit = kit_changes
    config, digest, tree = installed_world(kit, tmp_path)
    ws = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", finished_at="2026-11-27T00:00:00Z",
                                            inputs_digest=digest)})
    runner = Seeing(apply_values(kit["commit"]), app=APP, shows=[tf_show(databricks_grant__a="noop")], tf_plans=[0, 0])
    (tmp_path / "w").mkdir()
    rc, runner, _ = deploy_run(kit, tools, "--env", ENV, "--config", str(config), "--mode", "bootstrap", runner=runner,
                               client=Client(workspace=ws), work_root=tmp_path / "w")
    assert rc == 0 and runner.held and set(runner.held) == {(INSTALLED_KIT.encode(), kit["changes"].manifest(tree), ())}


def test_applied_inputs_beside_a_release_that_carries_the_environment_are_refused(kit_changes, tools, tmp_path):
    from test_deploy import Runner, boot_values

    kit = kit_changes
    ws = Workspace(files={RECORD_AT: record(kit, status="finished", inputs_digest="a" * 64)})
    with pytest.raises(SystemExit, match="names applied inputs .inputs_digest aaaaaaaaaaaa., and the release carries config/dev/ itself"):
        deploy_run(kit, tools, runner=Runner(boot_values(kit["commit"])), client=Client(workspace=ws), work_root=tmp_path)


def test_applied_inputs_that_move_the_catalog_or_kit_folder_are_refused(kit_changes, tools, tmp_path):
    kit = kit_changes
    config, digest, _ = installed_world(kit, tmp_path)
    ws = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", inputs_digest=digest)})

    class Moving(Seeing):
        def __call__(self, cmd, env, cwd, stdin=""):
            if cmd[0] == "terraform" and "console" in cmd and "yamldecode" not in stdin and self.views:
                self.values["vars"]["core"]["catalog"] = "elsewhere"  # every console call after the first
            return super().__call__(cmd, env, cwd, stdin)

    (tmp_path / "w").mkdir()
    with pytest.raises(SystemExit, match="the applied inputs .{12} move kit.yaml's catalog, which no change does"):
        deploy_run(kit, tools, "--env", ENV, "--config", str(config), runner=Moving(prod_values(kit["commit"])),
                   client=Client(workspace=ws), work_root=tmp_path / "w")


# ---- EXTERNAL_USE_SCHEMA on cap_obs (PR-2b-3a-2, the owner's decision 2) ----

def external(principal):
    return lambda api: setattr(api, "schema_pages", [[], [{"principal": principal, "privileges": [
        {"privilege": "USE_SCHEMA"}, {"privilege": "EXTERNAL_USE_SCHEMA", "inherited_from_type": "CATALOG", "inherited_from_name": "c"}]}]])


def test_external_use_on_cap_obs_stops_the_apply_before_the_approval_is_read(world):
    w = world()
    runner = w.runner()
    with pytest.raises(SystemExit, match=r"engine-sp holds EXTERNAL_USE_SCHEMA on c\.cap_obs: an external engine's credentials can "
                                         r"write the approvals table's storage directly"):
        w.run(runner=runner, api=external("engine-sp"))
    assert w.asked == [] and deployed(runner) == [] and not applied_tf(runner)


def test_cap_obs_privileges_that_cant_be_read_stop_the_apply(world):
    from databricks.sdk.errors import PermissionDenied

    w = world()
    with pytest.raises(SystemExit, match=r"c\.cap_obs's privileges can't be read as cap-ci \(PermissionDenied\)"):
        w.run(api=lambda api: api.refuse.update(SCHEMA=PermissionDenied("a body")))
    assert w.asked == []


def test_the_apply_reads_cap_obs_privileges_first(world, capsys):
    w = world()
    reads = []
    rc, _, client = w.run(api=lambda api: reads.append(api))
    out = capsys.readouterr().out
    assert rc == 0 and out.index('"step": "external_use"') < out.index('"step": "approval"')
    assert reads[0].schema_reads == [("/api/2.1/unity-catalog/effective-permissions/schema/c.cap_obs", {"max_results": 0})]


# ---- an upgrade's command center (PR-2b-3a-2, the owner's decision 1) ----

OLD = "d" * 64


def ran_app(runner):
    return [i for i, c in enumerate(runner.calls) if c["cmd"][:4] == ["databricks", "bundle", "run", "cap_admin"]]


def test_an_upgrade_deploys_every_bundle_then_runs_the_command_centers_code_last(world, capsys):
    w = world(base_release=OLD)
    rc, runner, client = w.run()
    out = capsys.readouterr().out
    assert rc == 0, out
    assert [c["cwd"].name for c in deployed(runner)] == ["core", "admin", "telemetry", "evals"]  # each one's files, even with no change
    [run_at] = ran_app(runner)
    call = runner.calls[run_at]
    assert call["cmd"] == ["databricks", "bundle", "run", "cap_admin", "-t", "kit"] and call["cwd"].name == "admin"
    assert call["env"]["DATABRICKS_TOKEN"] == client.minted[-2] and "BUNDLE_VAR_kit_folder" in call["env"]
    assert runner.calls[run_at + 1]["cmd"] == ["databricks", "apps", "get", "cap-admin", "-o", "json"]
    moved, owed_paid = steps(out, "install_record")[-2:]
    assert moved["applied_change"] == ID and out.index('"step": "admin_code"') > out.index('"applied_change"')  # after the record moved
    [step] = steps(out, "admin_code")
    assert step["ok"] is True and step["deployment"] == "SUCCEEDED" and step["source_is_the_bundles"] is True
    assert w.record()["release"] == w.kit["anchor"] and w.record()["admin_code_at"] == owed_paid["admin_code_at"]
    assert all(len(steps(out, f"{b}_deploy")) == 1 for b in ("core", "admin", "telemetry", "evals"))
    assert {b: s[0].get("files_only") for b in ("core", "admin", "telemetry", "evals") for s in [steps(out, f"{b}_deploy")]} == {
        "core": None, "admin": "upgrade, plan all skip", "telemetry": "upgrade, plan all skip", "evals": "upgrade, plan all skip"}


def test_an_upgrade_with_no_input_change_reuses_the_applied_inputs_and_moves_the_release(world, capsys):
    """Before release D: an adopter's plain upgrade. The tree's inputs are the base's, so the applied folder is reused, never written
    again, the record keeps its inputs_digest and moves to the release, and the command center's code still runs last."""
    w = world(edits={}, installed=True, base_release=OLD)
    assert w.base[1] == w.tree[1] == w.installed
    rc, runner, _ = w.run()
    out = capsys.readouterr().out
    assert rc == 0, out
    [inputs] = steps(out, "inputs")
    assert inputs["written"] is False and inputs["reused"] is True and inputs["digest"] == w.installed
    after = w.record()
    assert after["release"] == w.kit["anchor"] and after["inputs_digest"] == w.installed and after["applied_change"] == ID
    assert after["admin_code_at"] and [c["cwd"].name for c in deployed(runner)] == ["core", "admin", "telemetry", "evals"]
    [change] = steps(out, "change")
    assert change["files"] == 0 and change["diff"] == ["upgrade only: no input changes"]


def test_an_inputs_only_change_never_runs_the_command_center(world, capsys):
    w = world()
    rc, runner, _ = w.run()
    assert rc == 0 and ran_app(runner) == [] and steps(capsys.readouterr().out, "admin_code") == []
    assert [c["cwd"].name for c in deployed(runner)] == ["core"] and "admin_code_at" not in w.record()


def test_an_inputs_only_change_after_an_upgrade_whose_step_failed_runs_it(world, capsys):
    w = world(record_over={"admin_code_at": None})
    rc, runner, _ = w.run()
    assert rc == 0 and len(ran_app(runner)) == 1 and w.record()["admin_code_at"]
    assert [c["cwd"].name for c in deployed(runner)] == ["core"]  # the release didn't move: its files are there from the upgrade


@pytest.mark.parametrize("fail, app, says", [
    (("admin", "run"), APP, "bundle run cap_admin failed: cap-admin still runs the previous release's code"),
    (None, None, "cap-admin can't be read back after its run"),
    (None, {**APP, "active_deployment": {**APP["active_deployment"], "status": {"state": "FAILED"}}},
     "isn't a successful one of /Workspace/Users/ci/.bundle/cap-admin/prod/files/app: cap-admin still runs the previous release's code"),
    (None, {**APP, "active_deployment": {**APP["active_deployment"], "source_code_path": "/Workspace/elsewhere"}}, "isn't a successful one"),
])
def test_a_command_center_that_doesnt_take_the_code_fails_the_run_and_undoes_nothing(world, capsys, fail, app, says):
    w = world(base_release=OLD)
    runner = w.runner(fail=fail)
    runner.app = app
    rc, runner, _ = w.run(runner=runner)
    out = capsys.readouterr().out
    assert rc == 1 and steps(out, "done")[-1] == {**steps(out, "done")[-1], "ok": False, "failed": "admin_code", "applied": True}
    [step] = steps(out, "admin_code")
    assert step["ok"] is False and says in step["reason"]
    after = w.record()  # what's applied stays applied, with the step owed
    assert after["release"] == w.kit["anchor"] and after["applied_change"] == ID and after["admin_code_at"] is None


def test_the_same_apply_run_again_resumes_only_the_command_centers_code(world, capsys):
    w = world(base_release=OLD)
    first = w.runner(fail=("admin", "run"))
    assert w.run(runner=first)[0] == 1
    capsys.readouterr()
    rc, runner, _ = w.run()
    out = capsys.readouterr().out
    assert rc == 0 and len(w.asked) == 1  # the approval was read by the first run only
    assert [c["cmd"][:3] for c in runner.calls if c["cmd"][0] != "terraform"] == [
        ["databricks", "bundle", "run"], ["databricks", "apps", "get"]]  # nothing planned, deployed or applied again
    assert not [c for c in runner.calls if c["cmd"][0] == "terraform" and "console" not in c["cmd"]]
    [resume] = steps(out, "resume")
    assert resume["owed"] == "admin_code" and resume["applied_change"] == ID
    assert w.record()["admin_code_at"] and steps(out, "done")[-1]["resumed"] == "admin_code"


def test_an_apply_whose_step_is_paid_does_nothing_again(world, capsys):
    w = world(record_over={"applied_change": ID, "applied_at": "2026-11-28T10:00:00Z", "admin_code_at": "2026-11-28T10:05:00Z"})
    rc, runner, _ = w.run()
    assert rc == 0 and ran_app(runner) == [] and steps(capsys.readouterr().out, "done")[0]["already_applied"] == ID


def test_a_record_that_changed_during_the_command_centers_step_isnt_marked(world, capsys):
    w = world(base_release=OLD)
    runner = w.runner()

    def bump(cmd, env, cwd, stdin=""):
        if cmd[:3] == ["databricks", "apps", "get"]:  # another apply moved the record while the app deployed
            w.workspace.files[RECORD_AT] = record(w.kit, environment=ENV, status="finished", release="f" * 64)
        return type(runner).__call__(runner, cmd, env, cwd, stdin)

    rc, _, _ = w.run(runner=bump)
    out = capsys.readouterr().out
    assert rc == 1 and "the record changed during this run: cap-admin runs the new code, and the record doesn't say so" in \
        steps(out, "install_record")[-1]["reason"]
    assert "admin_code_at" not in w.record()


def test_a_record_that_cant_be_marked_says_the_code_is_deployed(world, capsys):
    from databricks.sdk.errors import PermissionDenied

    w = world(base_release=OLD)
    writes = {"n": 0}
    real = w.workspace.import_

    def refusing(path, content=None, format=None, overwrite=False):
        writes["n"] += 1
        if writes["n"] > 1:  # the record moved; marking the step is refused
            raise PermissionDenied("a body")
        return real(path, content=content, format=format, overwrite=overwrite)

    w.workspace.import_ = refusing
    rc, _, _ = w.run()
    out = capsys.readouterr().out
    assert rc == 1 and steps(out, "admin_code")[-1]["ok"] is True
    assert "cap-admin runs the new code, and the record doesn't say so" in steps(out, "install_record")[-1]["reason"]
    assert w.record()["admin_code_at"] is None and steps(out, "done")[-1]["applied"] is True


@pytest.mark.parametrize("bend, says", [
    (lambda r: setattr(r, "app_text", "not json"), "code step stopped at the refusal above"),
    (lambda r: setattr(r, "raise_on_run", RuntimeError("boom")), "code step failed (RuntimeError)"),
])
def test_a_command_center_step_that_refuses_or_raises_still_ends_with_its_done_line(world, capsys, bend, says):
    w = world(base_release=OLD)
    runner = w.runner()
    bend(runner)
    rc, _, _ = w.run(runner=Bent(runner))
    out = capsys.readouterr().out
    assert rc == 1 and steps(out, "done")[-1]["failed"] == "admin_code" and steps(out, "done")[-1]["applied"] is True
    assert says in steps(out, "admin_code")[-1]["reason"] and w.record()["admin_code_at"] is None


class Bent:
    """A runner whose `apps get` answers `app_text`, or whose `bundle run` raises `raise_on_run`."""

    def __init__(self, inner):
        self.inner = inner

    def __getattr__(self, name):
        return getattr(self.inner, name)

    def __call__(self, cmd, env, cwd, stdin=""):
        if cmd[:3] == ["databricks", "bundle", "run"] and getattr(self.inner, "raise_on_run", None):
            raise self.inner.raise_on_run
        if cmd[:3] == ["databricks", "apps", "get"] and getattr(self.inner, "app_text", None):
            self.inner.calls.append({"cmd": cmd, "env": env, "cwd": Path(cwd), "stdin": stdin})
            return 0, self.inner.app_text, ""
        return self.inner(cmd, env, cwd, stdin)


def test_the_compute_state_isnt_gated_on(world, capsys):
    w = world(base_release=OLD)
    runner = w.runner()
    runner.app = {**APP, "compute_status": {"state": "STOPPED"}}
    rc, _, _ = w.run(runner=runner)
    assert rc == 0 and steps(capsys.readouterr().out, "admin_code")[0]["ok"] is True


# ---- II-7: an apply's rows in cap_obs.ci_runs, one per stage it started ----

def ci_rows(client) -> list[tuple]:
    if not client.api_client.statements:
        return []
    [body] = client.api_client.statements
    p = {x["name"]: x["value"] for x in body["parameters"]}
    return [(p[f"job{n}"], p[f"con{n}"], p[f"add{n}"], p[f"change{n}"], p[f"del{n}"]) for n in range(sum(k.startswith("job") for k in p))]


def test_an_apply_writes_a_row_per_stage_with_the_counts_its_plans_showed(world):
    w = world()
    rc, _, client = w.run()

    assert rc == 0
    assert ci_rows(client) == [("core", "success", "0", "1", "0"), ("admin", "success", "0", "0", "0"), ("terraform", "success", "1", "0", "0"),
                               ("telemetry", "success", "0", "0", "0"), ("evals", "success", "0", "0", "0")]
    [body] = client.api_client.statements
    shared = {x["name"]: x["value"] for x in body["parameters"] if x["name"] in ("tbl", "run", "ref", "sha", "url", "wf", "ev")}
    assert shared == {"tbl": "`c`.cap_obs.ci_runs", "run": str(RUN), "ref": f"release {w.kit['anchor'][:12]}", "sha": w.kit["commit"],
                      "url": f"https://example-dev.cloud.databricks.com/jobs/{JOB}/runs/{RUN}",
                      "wf": "cap-deploy", "ev": "workflow_dispatch"}
    assert body["warehouse_id"] == "wh1" and ":ev" in body["statement"]


def test_an_applys_rows_name_the_change_it_applied(world, capsys):
    rc, _, client = world().run()
    [body] = client.api_client.statements
    assert rc == 0 and {x["name"]: x["value"] for x in body["parameters"]}["cid"] == ID
    assert "plan_delete, url, change_id) SELECT" in body["statement"] and body["statement"].count(":url, :cid") == 5
    [said] = steps(capsys.readouterr().out, "ci_run")
    assert said["written"] is True and "change_id_dropped" not in said


def test_rows_a_table_without_change_id_refused_are_written_once_more_without_it(world, capsys):
    """An upgrade whose Terraform stage failed before it added the column: the statement naming change_id fails (FAILED, nothing
    written), and the same rows go once more without it."""
    w = world()
    rc, _, client = w.run(api=lambda api: setattr(api, "statement_reply", [{"status": {"state": "FAILED"}}, {"status": {"state": "SUCCEEDED"}}]))
    first, second = client.api_client.statements
    assert rc == 0 and "change_id" in first["statement"] and "change_id" not in second["statement"] and ":cid" not in second["statement"]
    assert "cid" not in {x["name"] for x in second["parameters"]} and ci_rows(SimpleNamespace(api_client=SimpleNamespace(statements=[second]))) == \
        ci_rows(SimpleNamespace(api_client=SimpleNamespace(statements=[first])))
    [said] = steps(capsys.readouterr().out, "ci_run")
    assert said["ok"] is True and said["written"] is True and said["change_id_dropped"] is True and said["rows"] == 5


@pytest.mark.parametrize("replies, says", [
    ([{"status": {"state": "FAILED"}}, {"status": {"state": "FAILED"}}], "ended FAILED"),  # the retry failed too: once only
    ([PermissionError("an SDK error, LEAKED-TEXT")], "PermissionError"),  # not a FAILED statement: a write may have landed, so no retry
    ([{"status": {"state": "CANCELED"}}], "ended CANCELED"),  # nor a cancelled one (a timeout's cancel may come after the write)
])
def test_only_a_failed_statement_is_sent_again_and_only_once(world, capsys, replies, says):
    w = world()
    rc, _, client = w.run(api=lambda api: setattr(api, "statement_reply", list(replies)))  # the fake takes them in turn
    out = capsys.readouterr().out
    [said] = steps(out, "ci_run")
    assert rc == 0 and len(client.api_client.statements) == len(replies) and said["written"] is False and says in said["warning"]
    assert "LEAKED-TEXT" not in out


def test_an_apply_stopped_inside_a_stage_leaves_that_stage_a_failure_and_none_after_it(world):
    w = world()
    runner = w.runner(core=[bundle_plan_json({**CORE, "resources.volumes.v": "delete"})])
    client = Client(workspace=w.workspace)
    client.api_client.jobs = w.jobs
    (w.tmp_path / "w").mkdir(exist_ok=True)
    with pytest.raises(SystemExit):
        deploy_run(w.kit, w.kit_tools, *w.argv, runner=runner, client=client, work_root=w.tmp_path / "w")

    assert ci_rows(client) == [("core", "failure", "0", "1", "1")]  # what its plan showed, and no stage after it


def test_an_upgrade_whose_command_center_code_didnt_deploy_marks_the_admin_stage_a_failure(world):
    w = world(base_release=OLD)
    rc, _, client = w.run(runner=w.runner(fail=("admin", "run")))

    assert rc == 1
    assert [(stage, conclusion) for stage, conclusion, *_ in ci_rows(client)] == [
        ("core", "success"), ("admin", "failure"), ("terraform", "success"), ("telemetry", "success"), ("evals", "success")]


def test_an_apply_that_does_nothing_again_writes_no_rows(world):
    rc, _, client = world(record_over={"applied_change": ID, "applied_at": "2026-11-28T10:00:00Z"}).run()
    assert rc == 0 and client.api_client.statements == []


def test_an_apply_that_only_resumes_the_command_centers_code_writes_no_rows(world):
    w = world(base_release=OLD)
    assert w.run(runner=w.runner(fail=("admin", "run")))[0] == 1
    rc, _, client = w.run()  # the same run again: only the step that was owed
    assert rc == 0 and client.api_client.statements == []


# ---- the nightly drift check (drift-check mode): plan the installed release and inputs, write only its ci_runs rows ----

def drift_run(w, runner=None, trigger=None, extra=(), drop=(), bend=None):
    """drift-check on w's finished install, as a run of the Job (the scheduler's, when trigger is PERIODIC)."""
    argv = ["--env", ENV, "--config", str(w.config), "--mode", "drift-check", "--approvers-group", GROUP, "--job-run", str(RUN), *extra]
    argv = [x for x in argv if x not in drop]
    a = w.kit["deploy"].parse(["--release-zip", str(w.kit["zip"]), "--release", w.kit["anchor"], "--env", "dev", *argv])
    w.jobs = Jobs(a)
    if trigger:
        w.jobs.runs[RUN]["trigger"] = trigger
    client = Client(workspace=w.workspace)
    client.api_client.jobs = w.jobs
    client.no_job_run = "--job-run" in drop  # deploy_run adds the Job's run unless told not to
    if bend:
        bend(client)
    (w.tmp_path / "w").mkdir(exist_ok=True)
    runner = runner or w.runner(core=[bundle_plan_json(CORE)], tf_plans=(2,))
    return deploy_run(w.kit, w.kit_tools, *argv, runner=runner, client=client, work_root=w.tmp_path / "w")


def test_drift_check_plans_every_stage_and_records_its_counts_as_plan_rows(world, capsys):
    w = world()
    before = dict(w.workspace.files)
    rc, runner, client = drift_run(w)
    out = capsys.readouterr().out

    assert rc == 0, out
    assert ci_rows(client) == [("core", "success", "0", "1", "0"), ("admin", "success", "0", "0", "0"), ("terraform", "success", "1", "0", "0"),
                               ("telemetry", "success", "0", "0", "0"), ("evals", "success", "0", "0", "0")]
    [body] = client.api_client.statements
    p = {x["name"]: x["value"] for x in body["parameters"]}
    assert p["wf"] == "cap-deploy-plan" and p["ev"] == "workflow_dispatch"  # a run started by hand (ONE_TIME, or none)
    assert "cid" not in p and "change_id" not in body["statement"]  # a drift check applies no change: change_id stays null
    done = steps(out, "done")[-1]
    assert done["ok"] is True and done["drift"] == ["core", "terraform"] and "drift:" in done["note"]
    # writes nothing else: no record, no inputs, no approval read, no deploy or apply
    assert w.workspace.files == before and w.workspace.writes == [] and not w.inputs().exists() and w.asked == []
    assert deployed(runner) == [] and applied_tf(runner) == []
    assert {c["cmd"][1] for c in runner.calls if c["cmd"][0] == "terraform" and "console" not in c["cmd"]} == {"init", "plan", "show"}
    assert {c["cmd"][2] for c in runner.calls if c["cmd"][:2] == ["databricks", "bundle"]} == {"validate", "plan"}
    assert not [c for c in client.api_client.calls if c[0] != "GET"]  # the one write is the statement, kept apart in `statements`


@pytest.mark.parametrize("trigger, event", [("PERIODIC", "schedule"), ("ONE_TIME", "workflow_dispatch"), (None, "workflow_dispatch")])
def test_a_drift_checks_event_comes_only_from_the_runs_own_trigger(world, trigger, event):
    rc, _, client = drift_run(world(), trigger=trigger)
    [body] = client.api_client.statements
    assert rc == 0 and {x["name"]: x["value"] for x in body["parameters"]}["ev"] == event


def test_stages_a_failed_drift_check_never_reached_get_failure_rows_not_last_nights(world, capsys):
    """The command center reads the latest row per stage: a stage the check never planned must not keep the night before's."""
    w = world()
    rc, _, client = drift_run(w, runner=w.runner(core=[bundle_plan_json(CORE)], tf_plans=(2,), fail=("telemetry", "plan")))
    assert rc == 1
    assert ci_rows(client) == [("core", "success", "0", "1", "0"), ("admin", "success", "0", "0", "0"), ("terraform", "success", "1", "0", "0"),
                               ("telemetry", "failure", "", "", ""), ("evals", "failure", "", "", "")]
    [said] = steps(capsys.readouterr().out, "not_reached")
    assert said["stages"] == ["evals"] and said["reason"] == "not reached: telemetry failed"


def test_a_drift_check_grants_nothing_even_when_a_planned_user_lacks_use_catalog(world):
    """catalog_access only reads in the drift check: a principal the plan names without USE_CATALOG is reported, never granted."""
    from databricks.sdk.errors import PermissionDenied

    w = world()
    show = {**SHOW, "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": ["new@example.invalid"]}}}}

    def no_writes(client):
        client.api_client.held = {}
        client.api_client.refuse = {"PATCH": PermissionDenied("a drift check must never grant")}
    rc, _, client = drift_run(w, runner=w.runner(core=[bundle_plan_json(CORE)], tf_plans=(2,), show=show), bend=no_writes)
    assert rc == 0 and not [c for c in client.api_client.calls if c[0] == "PATCH"]


def test_a_drift_check_with_no_drift_says_so(world, capsys):
    w = world()
    quiet = {"resource_changes": [], "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": []}}}}
    rc, _, _ = drift_run(w, runner=w.runner(core=[bundle_plan_json({k: "skip" for k in CORE})], tf_plans=(0,), show=quiet))
    done = steps(capsys.readouterr().out, "done")[-1]
    assert rc == 0 and done["drift"] == [] and done["note"].startswith("no drift")


@pytest.mark.parametrize("over, says", [
    ({"status": "started", "finished_at": None}, "works on a finished install"),
    ({"environment": "dev"}, "works on a finished install"),
])
def test_drift_check_needs_a_finished_install_and_writes_nothing_without_one(world, capsys, over, says):
    w = world(record_over=over)
    with pytest.raises(SystemExit):
        drift_run(w)
    assert w.workspace.writes == [] and says in capsys.readouterr().out


@pytest.mark.parametrize("extra, drop, says", [
    (("--dry-run",), (), "--dry-run belong to --mode remove"),
    (("--stages", "core"), (), "plans every stage of the installed inputs"),
    ((), ("--job-run", str(RUN)), "runs only as a run of the Job"),
])
def test_drift_check_refuses_what_isnt_its(world, capsys, extra, drop, says):
    with pytest.raises(SystemExit):
        drift_run(world(), extra=extra, drop=drop)
    assert says in capsys.readouterr().out


# ---- command_center_group's check runs before any stage in apply and drift-check too ----

@pytest.mark.parametrize("mode", ["apply", "drift-check"])
def test_a_command_center_group_the_workspace_cant_see_stops_apply_and_drift_check_before_any_stage(world, capsys, mode):
    w = world()
    runner = w.runner(core=[bundle_plan_json(CORE)], tf_plans=(2,))
    for b in ("core", "admin"):
        runner.values["vars"][b]["command_center_group"] = "nobody-here"
    with pytest.raises(SystemExit):
        if mode == "apply":
            client = Client(workspace=w.workspace)
            client.api_client.jobs = w.jobs
            client.api_client.workspace_groups = []
            (w.tmp_path / "w").mkdir(exist_ok=True)
            deploy_run(w.kit, w.kit_tools, *w.argv, runner=runner, client=client, work_root=w.tmp_path / "w")
        else:
            argv = ["--env", ENV, "--config", str(w.config), "--mode", "drift-check", "--approvers-group", GROUP, "--job-run", str(RUN)]
            a = w.kit["deploy"].parse(["--release-zip", str(w.kit["zip"]), "--release", w.kit["anchor"], "--env", "dev", *argv])
            client = Client(workspace=w.workspace)
            client.api_client.jobs = Jobs(a)
            client.api_client.workspace_groups = []
            (w.tmp_path / "w").mkdir(exist_ok=True)
            deploy_run(w.kit, w.kit_tools, *argv, runner=runner, client=client, work_root=w.tmp_path / "w")
    assert "no workspace group has that name" in capsys.readouterr().out
    assert not [c for c in runner.calls if c["cmd"][:2] == ["databricks", "bundle"]] and applied_tf(runner) == []


class Grouping(Seeing):
    """Seeing, plus bundle-vars' command_center_group: the top-level value of the kit.yaml each module console call reads reaches core
    and admin (none: the bundles' default)."""

    def __call__(self, cmd, env, cwd, stdin=""):
        if cmd[0] == "terraform" and "console" in cmd and "yamldecode" not in stdin:
            group = yaml.safe_load((Path(cwd) / "config" / ENV / "kit.yaml").read_text()).get("command_center_group")
            for b in ("core", "admin"):
                self.values["vars"][b].pop("command_center_group", None)
                if group is not None:
                    self.values["vars"][b]["command_center_group"] = group
        return super().__call__(cmd, env, cwd, stdin)


GONE_KIT = KIT_YAML + 'command_center_group: "gone-group"\n'  # the installed kit.yaml's group, deleted since


def test_a_change_that_names_a_group_the_workspace_sees_applies_though_the_installed_one_is_gone(world, capsys):
    """The installed group isn't checked when a change follows: the change's own kit.yaml is, so a change is the way out of a deleted group."""
    w = world(kit_yaml=GONE_KIT, edits={f"config/{ENV}/kit.yaml": (KIT_YAML + 'command_center_group: "visible-group"\n').encode()})
    rc, runner, client = w.run(runner=w.runner(cls=Grouping),
                               api=lambda api: setattr(api, "workspace_groups", [{"id": "9", "displayName": "visible-group"}]))
    out = capsys.readouterr().out
    assert rc == 0 and client.api_client.group_reads == [{"filter": 'displayName eq "visible-group"', "attributes": "id,displayName"}]
    group_steps = [json.loads(line) for line in out.splitlines() if '"step": "command_center_group"' in line]
    assert out.index('"step": "command_center_group"') < out.index('"step": "core_validate"')
    assert [s.get("group") for s in group_steps] == ["visible-group"]


def test_a_change_that_names_a_group_the_workspace_cant_see_is_refused_as_the_changes(world, capsys):
    w = world(edits={f"config/{ENV}/kit.yaml": (KIT_YAML + 'command_center_group: "nobody-here"\n').encode()})
    runner = w.runner(cls=Grouping)
    with pytest.raises(SystemExit):
        w.run(runner=runner, api=lambda api: setattr(api, "workspace_groups", []))
    assert "command_center_group 'nobody-here' (from the change's kit.yaml): no workspace group has that name" in capsys.readouterr().out
    assert not [c for c in runner.calls if c["cmd"][:2] == ["databricks", "bundle"]] and applied_tf(runner) == []


def test_a_plan_without_a_change_refuses_a_gone_installed_group_and_names_both_ways_out(kit_changes, tools, tmp_path, capsys):
    config = applied(tmp_path, kit_yaml=GONE_KIT)  # version 0: the installed inputs
    (tmp_path / "w").mkdir()
    client = Client(workspace=Workspace(files={RECORD_AT: record(kit_changes, environment=ENV, status="finished")}))
    client.api_client.workspace_groups = []
    runner = Grouping(prod_values(kit_changes["commit"]))
    with pytest.raises(SystemExit):
        deploy_run(kit_changes, tools, "--env", ENV, "--config", str(config), runner=runner, client=client, work_root=tmp_path / "w")
    out = capsys.readouterr().out
    assert "command_center_group 'gone-group' (from the installed kit.yaml): no workspace group has that name" in out
    assert "Recreate or assign that group, or draft a change set whose kit.yaml names an existing one" in out
    assert not [c for c in runner.calls if c["cmd"][:2] == ["databricks", "bundle"]]


def test_a_planned_change_naming_a_group_the_workspace_sees_plans_though_the_installed_one_is_gone(kit_changes, tools, tmp_path):
    """plan's --change form (a person's, from a checkout): as with the Job's --change-id, the installed group isn't checked first."""
    kit = kit_changes
    config = applied(tmp_path, kit_yaml=GONE_KIT)  # version 0: the installed inputs
    folder = draft(kit, "chg")
    change_set(kit, folder, config, {f"config/{ENV}/kit.yaml": (KIT_YAML + 'command_center_group: "visible-group"\n').encode()})
    client = Client(workspace=Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished")}))
    client.api_client.workspace_groups = [{"id": "9", "displayName": "visible-group"}]
    (tmp_path / "w").mkdir()
    rc, _, client = deploy_run(kit, tools, "--env", ENV, "--config", str(config), "--change", str(folder),
                               runner=Grouping(prod_values(kit["commit"])), client=client, work_root=tmp_path / "w")
    assert rc == 0 and client.api_client.group_reads == [{"filter": 'displayName eq "visible-group"', "attributes": "id,displayName"}]


def test_a_bootstrap_run_again_on_an_install_names_the_installed_kit_yaml_and_a_change_set(kit_changes, tools, tmp_path, capsys):
    """A bootstrap after an apply reads the applied inputs, so config/<env>/kit.yaml and install again wouldn't move the group."""
    kit = kit_changes
    digest, _ = applied_folder(kit, applied(tmp_path / "installed", kit_yaml=INSTALLED_KIT + 'command_center_group: "gone-group"\n'))
    ws = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", finished_at="2026-11-27T00:00:00Z",
                                            inputs_digest=digest)})
    client = Client(workspace=ws)
    client.api_client.workspace_groups = []
    runner = Grouping(apply_values(kit["commit"]), app=APP)
    (tmp_path / "w").mkdir()
    with pytest.raises(SystemExit):
        deploy_run(kit, tools, "--env", ENV, "--config", str(applied(tmp_path)), "--mode", "bootstrap", runner=runner, client=client,
                   work_root=tmp_path / "w")
    out = capsys.readouterr().out
    assert "command_center_group 'gone-group' (from the installed kit.yaml)" in out and "draft a change set" in out
    assert "run install again" not in out and not [c for c in runner.calls if c["cmd"][:2] == ["databricks", "bundle"]]


def test_an_apply_that_only_resumes_the_command_centers_code_checks_the_group_first(world, capsys):
    """The resume branch deploys admin_code before any stage: the group check (in checked_values) runs before it."""
    w = world(base_release=OLD)
    assert w.run(runner=w.runner(fail=("admin", "run")))[0] == 1  # the code step failed: owed
    capsys.readouterr()
    runner = w.runner()
    for b in ("core", "admin"):
        runner.values["vars"][b]["command_center_group"] = "nobody-here"
    with pytest.raises(SystemExit):
        w.run(runner=runner, api=lambda api: setattr(api, "workspace_groups", []))
    assert "(from the installed kit.yaml): no workspace group has that name" in capsys.readouterr().out and ran_app(runner) == []
