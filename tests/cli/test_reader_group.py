"""Studio can connect only the empty, already approved group in the selected workspace."""

import json
import time
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest
from databricks.sdk.errors import NotFound

from harnessops import design, reader_group as groups, reader_plan, reader_request
from harnessops.errors import CliError


@pytest.fixture
def link(monkeypatch):
    name = "cap-study-model-101-prod-coding_astra"
    host = "https://team.cloud.databricks.com"
    study = {
        "study_id": "trial", "revision_num": 3, "owner_user": "operator@example.org", "status": "study_locked",
        "purpose_brief": {"execution": {"kind": "data", "verification": "live_workspace", "harness": "codex"}},
        "arms_plan": {"current_model": "openai/kit.cap_gateway.coding_astra", "arms": [{"reader_pair": "b" * 64}]},
    }
    access = {"studyId": "trial", "revision": 3, "state": "attention"}
    state = NS(
        visible=False, access=access, study=study, group={"id": "12", "displayName": name},
        rows=[], calls=[], rights={"EXECUTE"}, name=name,
        expected={"principal": {"principal_id": 12, "group_name": name}, "permissions": ["USER"]},
    )

    def read(path):
        if path.endswith("reader-access"):
            return state.access.copy()
        if path.endswith("/trial"):
            return {"study": study.copy(), "canEdit": True}
        assert path == "/api/cc/context"
        return {"target": "prod", "workspaceId": "101", "catalog": "kit", "user": "operator@example.org"}

    client = NS(user=study["owner_user"], workspace_id="101", workspace_url=host, get=read)

    def visible(id):
        if not state.visible:
            raise NotFound("Missing")
        return NS(id=id, display_name=name, roles=[], members=[], groups=[], entitlements=[NS(value="workspace-access")])

    def query(method, path, **kwargs):
        if method == "GET":
            if path == groups._ACCOUNT_GROUPS:
                return {"Resources": [state.group], "totalResults": 1}
            if path == groups._ACCOUNT_GROUPS + "/12":
                return state.group
            assert path == groups._ASSIGNMENTS
            return {"permission_assignments": state.rows}
        assert method == "PUT" and path == groups._ASSIGNMENTS + "/principals/12"
        req = NS(method=method, url=host+path, body=json.dumps(kwargs["body"]), headers=kwargs["headers"])
        assert state.adapter._allow(req) and not state.adapter._allow(req)
        state.calls.append(kwargs)
        state.rows.append(state.expected)
        state.visible = True
        if getattr(state, "lost", False):
            raise TimeoutError("private detail")
        return state.expected

    def workspace(profile, adapter):
        assert profile == "team"
        state.adapter = adapter
        return NS(api_client=NS(do=query), groups=NS(get=visible), config=NS(host=host))

    monkeypatch.setattr(groups, "_workspace", workspace)
    monkeypatch.setattr(reader_request, "_require_operator", Mock())
    monkeypatch.setattr(reader_plan, "_privileges", lambda *a, **kw: state.rights)
    monkeypatch.setattr("builtins.input", lambda: "connect group 12")
    args = NS(profile="team", study_id="trial", connect_group=True, format="text", non_interactive=False)
    state.run = lambda: design.access(args, client)
    state.args = args
    return state


def test_link_once_after_confirmation_and_reread(link):
    link.args.format = "json"
    assert link.run()["state"] == "review" and not link.calls
    link.args.format = "text"
    assert link.run()["state"] == "assigned"
    assert link.run()["state"] == "assigned"
    assert link.calls == [{"body": {"permissions": ["USER"]}, "headers": {"X-Databricks-Workspace-Id": "101"}}]


def test_metastore_discovery_during_review_stops_group_assignment(link, monkeypatch):
    def confirm():
        link.access.update(state="blocked", issue="metastore")
        return "connect group 12"

    monkeypatch.setattr("builtins.input", confirm)
    with pytest.raises(CliError, match="cannot isolate metadata"):
        link.run()
    assert not link.calls


@pytest.mark.parametrize("registered", [True, False])
def test_account_owner_allows_only_missing_protected_or_restricted_role_setup(link, registered):
    link.study.update(status="draft", claims_matrix={"rows": [{"protected_answer": {"question_id": "q"}}]})
    plan = link.study.pop("arms_plan")
    link.access.update(state="missing", protectedGrading=True, broadMetastoreOwner=True,
                       registration={"model": plan["current_model"]}, modelPolicy="enabled")
    if registered:
        link.access.update(state="available", restrictedSandbox=True, plan=plan, pair=plan["arms"][0]["reader_pair"],
                           readers=[{"mode": "existing"}] * 2, minutes=30, expiresAt=int(time.time()) + 7200)
    link.args.format = "json"
    review = link.run()["review"]
    expected = reader_plan.RESTRICTED_SANDBOX_NOTICE if registered else reader_plan.CONTROLLED_QUERY_NOTICE
    assert expected in review.values() and not link.calls
    link.args.format = "text"
    assert link.run()["state"] == "assigned" and len(link.calls) == 1


def test_broad_owner_blocks_legacy_role_setup_even_with_name_attestation(link):
    link.access.update(state="approved", broadMetastoreOwner=True, allowSyntheticNames=True)
    link.study.update(claims_matrix={"rows": [{"protected_answer": {"question_id": "q"}}]})
    with pytest.raises(CliError, match="--prepare-readers"):
        link.run()
    assert not link.calls


def test_no_retry_or_replacement_of_a_lost_write(link):
    link.lost = True
    with pytest.raises(CliError, match="verify the assignment"):
        link.run()
    assert link.run()["state"] == "assigned" and len(link.calls) == 1


def test_reader_setup_accepts_only_the_dedicated_groups_own_warehouse_use():
    right = NS(inherited=False, inherited_from_object=None, permission_level=NS(value="CAN_USE"))
    entry = NS(group_name="role", user_name=None, service_principal_name=None, all_permissions=[right])
    api = NS(list=lambda: [NS(id="sql", name="cap-evals")],
             get_permissions=lambda warehouse_id: NS(access_control_list=[entry]))
    ws = NS(warehouses=api)
    assert groups.warehouse_ready(ws, "role")
    assert not groups.warehouse_ready(ws, "other")
    right.inherited = True
    assert not groups.warehouse_ready(ws, "role")
    right.inherited = False
    right.permission_level.value = "CAN_MANAGE"
    assert not groups.warehouse_ready(ws, "role")


@pytest.mark.parametrize("change", ["member", "admin", "drift", "role", "unpublished", "owner", "other model"])
def test_no_unsafe_or_changed_assignment(link, change, monkeypatch):
    if change == "member":
        link.group["members"] = [{"value": "123"}]
    elif change == "role":
        link.group["roles"] = [{"value": "admin"}]
    elif change == "admin":
        link.rows.append({**link.expected, "permissions": ["ADMIN"]})
        link.visible = True
    elif change == "unpublished":
        link.rights.clear()
    elif change == "other model":
        link.study["arms_plan"]["current_model"] = "openai/another.cap_gateway.coding_astra"
    elif change == "owner":
        link.study["owner_user"] = "other@example.org"
    else:
        def change_group():
            link.group["members"] = [{"value": "321"}]
            return "connect group 12"
        monkeypatch.setattr("builtins.input", change_group)
    with pytest.raises(CliError):
        link.run()
    assert not link.calls
