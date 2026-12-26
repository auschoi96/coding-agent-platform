"""Study access is rendered only in cap-deploy's private copy of the core bundle."""

import hashlib
import json
import shutil
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest
import yaml

from conftest import REPO
from test_deploy import Runner, bundle_plan_json, real_terraform

RESOURCE = "bundles/core/resources/sql_warehouses.yml"
KEY = "resources.sql_warehouses.cap_evals_warehouse.permissions"
WORKSPACE = "/api/2.0/preview/scim/v2/Groups"
ACCOUNT = "/api/2.0/account/scim/v2/Groups"
DEFAULT = "cap-study-model-42-prod-coding_default"
ASTRA = "cap-study-model-42-prod-coding_astra"


class Groups:
    """Only workspace and account SCIM reads are available."""

    def __init__(self):
        self.api_client = self
        self.workspace = {DEFAULT: "51", ASTRA: "52"}
        self.detail = {}
        self.assignments = None
        self.reads = []

    def get_workspace_id(self):
        return 42

    def do(self, method, path, query=None):
        assert method == "GET"
        self.reads.append((path, query))
        if path == WORKSPACE:
            name = query["filter"].split('"')[1]
            return {"Resources": [{"displayName": name, "id": self.workspace[name]}] if name in self.workspace else []}
        if path == "/api/2.0/preview/permissionassignments":
            if self.assignments is not None:
                return self.assignments
            return {"permission_assignments": [
                {"principal": {"principal_id": int(gid), "group_name": name}, "permissions": ["USER"]}
                for name, gid in self.workspace.items()]}
        root, gid = path.rsplit("/", 1)
        assert root in (ACCOUNT, WORKSPACE)
        name, = [k for k, v in self.workspace.items() if v == gid]
        return {"id": gid, "displayName": name, **self.detail.get(root, {})}


def policy(*names, killed=(), **other):
    tf = {"study_reader_model_services": list(names), "extra_model_services": ["coding_astra"], **other}
    return {"workspace_id": "42", "study": {"config": {"terraform": tf}, "killed": list(killed),
                                             "created": ["coding_astra", "coding_default"]}}


@pytest.fixture
def resource(tmp_path):
    path = tmp_path / RESOURCE
    path.parent.mkdir(parents=True)
    shutil.copyfile(REPO / RESOURCE, path)
    return path


@pytest.mark.parametrize("values, expected", [
    ({}, []), (policy(), []), (policy("coding_default", killed=["coding_default"]), []),
    (policy("coding_default"), [DEFAULT]), (policy("coding_astra"), [ASTRA]),
    (policy("coding_default", "coding_astra"), [ASTRA, DEFAULT]),
    (policy("coding_astra", "coding_default", killed=["coding_astra"]), [DEFAULT]),
])
def test_render_is_additive_and_only_checks_live_groups(kit, tmp_path, resource, values, expected):
    client = Groups()
    client.workspace = {k: v for k, v in client.workspace.items() if k in expected}
    original = resource.read_bytes()
    deploy = kit["deploy"]
    groups = deploy.study_warehouse_permissions(tmp_path, "prod", values, client)
    assert groups == client.workspace
    assert len(client.reads) == 4 * len(expected)
    rendered = deploy.study_core_copy(resource.parent.parent, tmp_path, groups) / "resources" / resource.name if groups else resource
    assert resource.read_bytes() == original
    assert rendered.read_bytes().startswith(original)
    doc = yaml.safe_load(original)
    permissions = doc["resources"]["sql_warehouses"]["cap_evals_warehouse"]["permissions"]
    assert permissions == [{"level": "CAN_USE", "service_principal_name": "${var.eval_application_id}"},
                           {"level": "CAN_USE", "service_principal_name": "${var.trial_application_id}"},
                           {"level": "CAN_USE", "group_name": "${var.command_center_group}"}]
    permissions.extend({"level": "CAN_USE", "group_name": name} for name in expected)
    assert yaml.safe_load(rendered.read_bytes()) == doc
    assert (REPO / RESOURCE).read_bytes() == original


@pytest.mark.parametrize("values", [
    policy("coding_fast"), policy("coding_default", "coding_default"), policy("coding_astra", extra_model_services=[]),
    policy("coding_default", pilot_model_service_users={"coding_default": []}),
    policy("coding_default", developer_owned_model_services=["coding_default"]),
    policy("coding_default", model_service_users=[DEFAULT]), {**policy("coding_default"), "workspace_id": "43"},
])
def test_ineligible_study_policy_stops_before_scim_or_render(kit, tmp_path, resource, values):
    client = Groups()
    with pytest.raises(SystemExit):
        kit["deploy"].study_warehouse_permissions(tmp_path, "prod", values, client)
    assert not client.reads and resource.read_bytes() == (REPO / RESOURCE).read_bytes()


@pytest.mark.parametrize("root", [ACCOUNT, WORKSPACE])
@pytest.mark.parametrize("bad", [
    {"members": [{"value": "12"}]}, {"roles": [{"value": "admin"}]}, {"groups": [{"value": "34"}]},
    {"entitlements": [{"value": "allow-cluster-create"}]}, {"displayName": DEFAULT.upper()}, {"id": "91"},
    {"meta": {"resourceType": "WorkspaceGroup"}},
])
def test_unsafe_or_different_group_in_either_view_blocks_both(kit, tmp_path, resource, root, bad):
    client = Groups()
    client.detail[root] = bad
    with pytest.raises(SystemExit, match="same empty account"):
        kit["deploy"].study_warehouse_permissions(tmp_path, "prod", policy("coding_default", "coding_astra"), client)
    assert resource.read_bytes() == (REPO / RESOURCE).read_bytes()


@pytest.mark.parametrize("rights", [
    ["workspace-access"], ["databricks-sql-access"], ["workspace-access", "databricks-sql-access"],
])
def test_automatic_entitlements_are_workspace_only(kit, tmp_path, resource, rights):
    client = Groups()
    client.detail[WORKSPACE] = {"entitlements": [{"value": right} for right in rights]}
    client.detail[ACCOUNT] = client.detail[WORKSPACE]
    render = kit["deploy"].study_warehouse_permissions
    with pytest.raises(SystemExit, match="account entitlements"):
        render(tmp_path, "prod", policy("coding_default"), client)
    assert resource.read_bytes() == (REPO / RESOURCE).read_bytes()
    del client.detail[ACCOUNT]
    assert render(tmp_path, "prod", policy("coding_default"), client) == {DEFAULT: "51"}


@pytest.mark.parametrize("bad", [
    {"permission_assignments": []}, {"has_more": True, "permission_assignments": []},
    {"permission_assignments": [{"principal": {"principal_id": 51}, "permissions": ["ADMIN"]}]},
    {"permission_assignments": [{"principal": {"principal_id": 51}, "permissions": ["USER", "ADMIN"]}]},
    {"permission_assignments": [{"principal": {"principal_id": 51}, "permissions": ["USER"], "error": "failed"}]},
    {"permission_assignments": [{"principal": {"principal_id": 51}, "permissions": ["USER"]}] * 2},
    {"permission_assignments": [{"principal": {"principal_id": 52, "group_name": DEFAULT}, "permissions": ["USER"]}]},
])
def test_visibility_is_insufficient_without_an_isolated_user_assignment(kit, tmp_path, resource, bad):
    client = Groups()
    client.assignments = bad
    with pytest.raises(SystemExit, match="assignment"):
        kit["deploy"].study_warehouse_permissions(tmp_path, "prod", policy("coding_default"), client)
    assert resource.read_bytes() == (REPO / RESOURCE).read_bytes()


def test_workspace_assignment_and_template_are_required(kit, tmp_path, resource):
    render = kit["deploy"].study_warehouse_permissions
    client = Groups()
    del client.workspace[DEFAULT]
    with pytest.raises(SystemExit, match="assigned"):
        render(tmp_path, "prod", policy("coding_default", "coding_astra"), client)
    assert resource.read_bytes() == (REPO / RESOURCE).read_bytes()
    resource.write_bytes(b"resources: {}\n")
    groups = render(tmp_path, "prod", policy("coding_astra"), client)
    with pytest.raises(SystemExit, match="template"):
        kit["deploy"].study_core_copy(resource.parent.parent, tmp_path, groups)
    assert resource.read_bytes() == b"resources: {}\n"


def test_core_deployment_leaves_the_evals_wheel_manifest_intact(kit, tmp_path, monkeypatch):
    deploy = kit["deploy"]
    wheel = deploy.build_wheel
    release = tmp_path / "kit"
    wheel.unpack_release(kit["zip"], release)
    before = wheel.verify_release(release, kit["anchor"])
    original = (release / RESOURCE).read_bytes()
    client = Groups()
    groups = deploy.study_warehouse_permissions(release, "prod", policy("coding_default"), client)
    monkeypatch.setattr(deploy, "mint", lambda _: None)
    runner = Runner({}, plans={"core": [bundle_plan_json({KEY: "update"}), bundle_plan_json({KEY: "skip"})]})
    assert deploy.bundle_stage("core", "apply", release, "kit", {"environment": "prod"}, client, "https://example.invalid",
                               tmp_path, tmp_path, tmp_path, runner, approved={"stages": {"core": ["update " + KEY]}},
                               study_groups=groups) == ""
    folder, = {c["cwd"] for c in runner.calls}
    assert folder == tmp_path / "study/bundles/core"
    assert (folder / "databricks.yml").read_bytes() == (release / "bundles/core/databricks.yml").read_bytes()
    assert DEFAULT in (folder / "resources/sql_warehouses.yml").read_text()
    assert (release / RESOURCE).read_bytes() == original
    assert wheel.verify_release(release, kit["anchor"]) == before
    assert (RESOURCE, False, original) in wheel.manifest_files(release, wheel.ROOTS)


def test_warehouse_reconciliation_is_confined_to_an_exact_terminated_reader_lease(kit, tmp_path, monkeypatch):
    deploy = kit["deploy"]
    monkeypatch.setattr(deploy, "VOLUMES", tmp_path)
    left, right = ["00000000-0000-4000-8000-00000000000" + i for i in ("1", "2")]
    wh = "1" * 16
    core = dict(catalog="kit", ci_application_id="ci", eval_application_id="runner", trial_application_id="trial")
    values = {"vars": {"core": core}, "workspace_id": "42"}
    groups = {ASTRA: "52"}

    def grant(principal, level, group=False, inherited=False):
        return SimpleNamespace(
            group_name=principal if group else None, user_name=None, service_principal_name=None if group else principal,
            all_permissions=[SimpleNamespace(inherited=inherited, inherited_from_object=None,
                                             permission_level=SimpleNamespace(value=level))],
        )

    keep = [grant("ci", "IS_OWNER"), grant("trial", "CAN_USE"), grant("runner", "CAN_USE"),
            grant("admins", "CAN_USE", True), grant("admins", "CAN_MANAGE", True, True)]
    current = [*keep, grant(left, "CAN_USE")]
    client = Mock()
    client.warehouses.list.return_value = [SimpleNamespace(name="cap-evals", id=wh)]
    client.warehouses.get_permissions.return_value = SimpleNamespace(access_control_list=current)
    run = SimpleNamespace(run_id=123, end_time=456, job_id=10)
    client.jobs.get_run.return_value = run
    client.jobs.get.return_value = SimpleNamespace(run_as_user_name="runner")

    def scope():
        return deploy.study_warehouse_scope(client, "prod", values, values, groups)

    with pytest.raises(SystemExit):
        scope()
    root = tmp_path / "kit/cap_ops/inputs/_studio_readers/prod"
    for sub in ("pending", "profiles"):
        (root / sub).mkdir(parents=True)
    packet = json.dumps({"workspace_id": "42", "warehouse_id": wh, "study_id": "example",
                         "readers": [{"application_id": left}, {"application_id": right}]}).encode()
    (root / "profiles/example.json").write_bytes(packet)
    pending = root / "pending/123.json"
    lease = dict(request={"catalog": "kit", "env": "prod", "study": "example", "run": "123",
                          "revision": 3, "pair": hashlib.sha256(packet).hexdigest()},
                 workspace="42", warehouse=wh, closing=True,
                 items=[{"app": left, "added": ["warehouse"], "needed": ["warehouse"], "removals": {"warehouse": "sent"}},
                        {"app": right, "added": []}])
    pending.write_text(json.dumps(lease))
    approved = scope()
    assert approved["cleanup"]["run"] == "123" and left not in json.dumps(approved)
    for bad in [dict(lease, closing=False), dict(lease, released=456), dict(lease, warehouse="0"*16),
                dict(lease, request=dict(lease["request"], pair="0"*64)),
                dict(lease, items=[dict(lease["items"][0], removals={}), lease["items"][1]])]:
        pending.write_text(json.dumps(bad))
        with pytest.raises(SystemExit):
            scope()
    pending.write_text(json.dumps(lease))
    run.end_time = 0
    with pytest.raises(SystemExit):
        scope()
    run.end_time = 456
    for bad in [[*keep, grant(right, "CAN_USE")], [*keep, grant(left, "CAN_MANAGE")],
                [*current, grant("other", "CAN_USE", True)], current[1:]]:
        client.warehouses.get_permissions.return_value.access_control_list = bad
        with pytest.raises(SystemExit):
            scope()
    client.warehouses.get_permissions.return_value.access_control_list = [*keep, grant(ASTRA, "CAN_USE", True)]
    new = scope()
    assert new["cleanup"] is None and new["current"] == new["desired"] == approved["desired"]
    assert approved["current"] != new["current"]
    bound = [{"step": "study_warehouse_permissions", "warehouse": "cap-evals", "level": "CAN_USE", "groups": groups},
             {"step": "study_warehouse_scope", "scope": approved}]
    args, envelope, _ = plan_output(deploy, bound)
    assert deploy.approved_envelope(*args, study_groups=groups, warehouse_scope=approved) == envelope
    args, _, _ = plan_output(deploy, bound)
    with pytest.raises(SystemExit, match="verified direct warehouse"):
        deploy.approved_envelope(*args, study_groups=groups, warehouse_scope=new)
    client.warehouses.update_permissions.assert_not_called()
    client.warehouses.set_permissions.assert_not_called()


def plan_output(deploy, records):
    """One successful governed plan with the real envelope format and a closed task-output transport."""
    args = SimpleNamespace(env="prod", plan_run="91", change_id="study-change", release="a" * 64)
    change = SimpleNamespace(base=("b" * 64, "c" * 64), tree=(args.release, "c" * 64))
    run = {"job_id": 90, "run_id": 91, "tasks": [{"run_id": 92}],
           "status": {"state": "TERMINATED", "termination_details": {"code": "SUCCESS"}},
           "job_parameters": [{"name": "mode", "value": "plan"}, {"name": "change", "value": args.change_id}]}
    stages = {stage: [] for stage in deploy.STAGES}
    stages["core"] = [(KEY, "update")]
    groups = next((s.get("groups") for s in records if s["step"] == "study_warehouse_permissions"), None)
    scope = next((s.get("scope") for s in records if s["step"] == "study_warehouse_scope"), None)
    envelope = deploy.envelope.envelope(args.release, change.base, change.tree, stages,
                                        reader_scope_sha256=deploy.envelope.reader_scope(groups, scope))
    lines = [{"step": "start", "mode": "plan", "release": args.release, "env": args.env},
             *records, {"step": "envelope", **envelope}]
    output = {"logs": "\n".join(map(json.dumps, lines))}
    api = Mock()
    api.do.side_effect = [run, output]
    return (SimpleNamespace(api_client=api), args, 90, change), envelope, output


def test_replanning_same_actions_cannot_reuse_approval_after_a_group_or_acl_change(kit):
    deploy = kit["deploy"]
    def plan(group, acl):
        records = [{"step": "study_warehouse_permissions", "warehouse": "cap-evals",
                    "level": "CAN_USE", "groups": {ASTRA: group}},
                   {"step": "study_warehouse_scope", "scope": {"current": acl}}]
        args, approved, _ = plan_output(deploy, records)
        assert deploy.approved_envelope(*args, study_groups={ASTRA: group}, warehouse_scope={"current": acl}) == approved
        return approved

    original = plan("52", "a" * 64)
    for changed in [plan("53", "a" * 64), plan("52", "b" * 64)]:
        assert original["stages"] == changed["stages"] and original["sha256"] != changed["sha256"]
        assert deploy.envelope.verify({**changed, "sha256": original["sha256"]})
        for bad in (None, "not-a-hash", original["reader_scope_sha256"]):
            assert deploy.envelope.verify({**changed, "reader_scope_sha256": bad})


@pytest.mark.parametrize("recreated", [False, True])
def test_apply_matches_both_group_ids_from_the_verified_plan_run(kit, tmp_path, resource, capsys, recreated):
    deploy = kit["deploy"]
    values = policy("coding_default", "coding_astra")
    client = Groups()
    deploy.study_warehouse_permissions(tmp_path, "prod", values, client)
    records = deploy.steps_of(capsys.readouterr().out)
    record, = records
    assert record["step"] == "study_warehouse_permissions"
    assert record["groups"] == {DEFAULT: "51", ASTRA: "52"}
    args, envelope, _ = plan_output(deploy, records)
    if recreated:
        client.workspace[DEFAULT] = "99"  # same name, empty, assigned USER, but a different account group
    apply = tmp_path / "apply"
    (apply / RESOURCE).parent.mkdir(parents=True)
    shutil.copyfile(REPO / RESOURCE, apply / RESOURCE)
    current = deploy.study_warehouse_permissions(apply, "prod", values, client)
    if recreated:
        with pytest.raises(SystemExit, match="study warehouse group record"):
            deploy.approved_envelope(*args, study_groups=current)
    else:
        assert deploy.approved_envelope(*args, study_groups=current) == envelope
    assert args[0].api_client.do.call_args_list == [
        call("GET", "/api/2.2/jobs/runs/get", query={"run_id": 91}),
        call("GET", "/api/2.2/jobs/runs/get-output", query={"run_id": 92}),
    ]


@pytest.mark.parametrize("case", [
    "missing", "duplicate", "names_only", "wrong_type", "wrong_name", "extra", "wrong_warehouse", "wrong_level",
    "truncated", "invalid_envelope", "disabled",
])
def test_plan_group_evidence_cannot_replace_or_weaken_envelope_checks(kit, case):
    deploy = kit["deploy"]
    groups = {DEFAULT: "51"}
    record = {"step": "study_warehouse_permissions", "warehouse": "cap-evals", "level": "CAN_USE", "groups": groups}
    edits = {"names_only": {"groups": [DEFAULT]}, "wrong_type": {"groups": {DEFAULT: 51}},
             "wrong_name": {"groups": {ASTRA: "51"}}, "extra": {"groups": {**groups, ASTRA: "52"}},
             "wrong_warehouse": {"warehouse": "other"}, "wrong_level": {"level": "CAN_MANAGE"}}
    records = [] if case in ("missing", "disabled") else [{**record, **edits.get(case, {})}]
    args, envelope, output = plan_output(deploy, records * (2 if case == "duplicate" else 1))
    if case == "disabled":
        assert deploy.approved_envelope(*args, study_groups={}) == envelope
        return
    reason = "study warehouse group record"
    if case == "truncated":
        output["logs_truncated"] = True
        reason = "cut short"
    if case == "invalid_envelope":
        output["logs"] = output["logs"].replace(envelope["sha256"], "0" * 64)
        reason = "isn't the hash"
    with pytest.raises(SystemExit, match=reason):
        deploy.approved_envelope(*args, study_groups=groups)


@pytest.mark.parametrize("drift", ["none", "identity", "membership", "unapproved", "skip_identity"])
def test_core_upgrade_rechecks_before_saved_plan_and_replans(kit, tmp_path, resource, monkeypatch, drift):
    deploy = kit["deploy"]
    client = Groups()
    groups = deploy.study_warehouse_permissions(tmp_path, "prod", policy("coding_default"), client)
    monkeypatch.setattr(deploy, "mint", lambda _: None)
    action = "skip" if drift == "skip_identity" else "update"
    runner = Runner({}, plans={"core": [bundle_plan_json({KEY: action}), bundle_plan_json({KEY: "skip"})]})
    approved = {"stages": {"core": [] if drift == "unapproved" else ["update " + KEY]}}
    if drift in ("identity", "skip_identity"):
        client.workspace[DEFAULT] = "53"
    if drift == "membership":
        client.detail[ACCOUNT] = {"members": [{"value": "12"}]}

    def apply():
        return deploy.bundle_stage("core", "apply", tmp_path, "kit", {}, client, "https://example.invalid", tmp_path,
                                   tmp_path, tmp_path, runner, approved=approved, upgrade=drift != "skip_identity", study_groups=groups)

    if drift == "none":
        assert apply() == ""
        assert [c["cmd"][2] for c in runner.calls] == ["validate", "plan", "deploy", "plan"]
        assert len(runner.deployed) == 1
    else:
        with pytest.raises(SystemExit, match="changed identity|same empty account|approved envelope"):
            apply()
        assert not runner.deployed


@pytest.mark.skipif(not real_terraform(), reason="requires Terraform 1.17")
def test_real_bundle_values_follow_target_overlay_and_kill_switch(kit, tmp_path, resource):
    deploy = kit["deploy"]
    for bundle in deploy.BUNDLES:
        path = Path("bundles") / bundle / "databricks.yml"
        (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(REPO / path, tmp_path / path)
    shutil.copytree(REPO / deploy.MODULE, tmp_path / deploy.MODULE)
    shutil.copyfile(REPO / "bundles/core/resources/model_services.yml", resource.with_name("model_services.yml"))
    resource.with_name("model_services_prod.yml").write_text(
        "targets:\n  kit:\n    resources:\n      model_services:\n        coding_astra:\n          model_service_id: coding_astra\n")
    folder = tmp_path / "config/prod"
    folder.mkdir(parents=True)
    (folder / "coding-agent-config.json").write_text("{}")
    env = {"PATH": f"{Path(shutil.which('terraform')).parent}:/usr/bin:/bin", "HOME": str(tmp_path), "CHECKPOINT_DISABLE": "1"}
    config = yaml.safe_load((REPO / "config/dev/kit.yaml").read_text())
    config["workspace_id"] = "42"
    tf = config["terraform"]
    tf.update(extra_model_services=["coding_astra"], developer_owned_model_services=[], pilot_model_service_users={})
    for names, killed in [([], []), (["coding_default", "coding_astra"], ["coding_default"])]:
        tf["study_reader_model_services"] = names
        (folder / "kit.yaml").write_text(yaml.safe_dump(config))
        (folder / "kill-switch.json").write_text(json.dumps({"killed_model_services": killed}))
        values = deploy.module_values(tmp_path, "prod", kit["commit"], env, deploy.run)
        assert not values["problems"] and values["target"] == "kit"
        groups = deploy.study_warehouse_permissions(tmp_path, "prod", values, Groups())
        assert groups == ({ASTRA: "52"} if names else {})
    core = deploy.study_core_copy(resource.parent.parent, tmp_path, groups)
    rendered = (core / "resources/sql_warehouses.yml").read_text()
    assert ASTRA in rendered and DEFAULT not in rendered
    assert (core / "resources/model_services_prod.yml").read_bytes() == resource.with_name("model_services_prod.yml").read_bytes()
