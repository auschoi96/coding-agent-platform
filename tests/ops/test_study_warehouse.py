"""Study access belongs to the existing core warehouse resource in cap-deploy's temporary release."""

import json
import shutil
from pathlib import Path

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
    groups = kit["deploy"].study_warehouse_permissions(tmp_path, "prod", values, client)
    assert groups == client.workspace
    assert len(client.reads) == 4 * len(expected)
    assert resource.read_bytes().startswith(original)
    doc = yaml.safe_load(original)
    permissions = doc["resources"]["sql_warehouses"]["cap_evals_warehouse"]["permissions"]
    assert permissions == [{"level": "CAN_USE", "service_principal_name": "${var.eval_application_id}"},
                           {"level": "CAN_USE", "service_principal_name": "${var.trial_application_id}"},
                           {"level": "CAN_USE", "group_name": "${var.command_center_group}"}]
    permissions.extend({"level": "CAN_USE", "group_name": name} for name in expected)
    assert yaml.safe_load(resource.read_bytes()) == doc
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
    with pytest.raises(SystemExit, match="template"):
        render(tmp_path, "prod", policy("coding_astra"), client)
    assert resource.read_bytes() == b"resources: {}\n"


@pytest.mark.parametrize("drift", ["none", "identity", "membership", "unapproved"])
def test_core_upgrade_rechecks_before_saved_plan_and_replans(kit, tmp_path, resource, monkeypatch, drift):
    deploy = kit["deploy"]
    client = Groups()
    groups = deploy.study_warehouse_permissions(tmp_path, "prod", policy("coding_default"), client)
    monkeypatch.setattr(deploy, "mint", lambda _: None)
    runner = Runner({}, plans={"core": [bundle_plan_json({KEY: "update"}), bundle_plan_json({KEY: "skip"})]})
    approved = {"stages": {"core": [] if drift == "unapproved" else ["update " + KEY]}}
    if drift == "identity":
        client.workspace[DEFAULT] = "53"
    if drift == "membership":
        client.detail[ACCOUNT] = {"members": [{"value": "12"}]}

    def apply():
        return deploy.bundle_stage("core", "apply", tmp_path, "kit", {}, client, "https://example.invalid", tmp_path,
                                   tmp_path, tmp_path, runner, approved=approved, upgrade=True, study_groups=groups)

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
        assert deploy.study_warehouse_permissions(tmp_path, "prod", values, Groups()) == ({ASTRA: "52"} if names else {})
    assert ASTRA in resource.read_text() and DEFAULT not in resource.read_text()
