"""Workspace-only enrollment for one empty model group already authorized by the kit."""

import re
import time
from contextlib import closing

from databricks.sdk.errors import NotFound

from .errors import CliError
from .review import checked_study, review, study_id
from .transport import _WorkspaceAdapter, _object, _sdk_call, _workspace

_ASSIGNMENTS = "/api/2.0/preview/permissionassignments"
_ACCOUNT_GROUPS = "/api/2.0/account/scim/v2/Groups"
_CHANGED = "The study, workspace assignment or dedicated group changed. Review reader setup again."
_UNKNOWN = "Could not verify the assignment. Check eval access with --connect-group before continuing."


def warehouse_ready(ws, name):
    """The workspace assignment alone does not give a reader its SQL entitlement."""
    warehouse, = [wh for wh in ws.warehouses.list() if wh.name == "cap-evals"]
    if warehouse.name != "cap-evals" or not warehouse.id:
        raise CliError(_CHANGED)
    acl = ws.warehouses.get_permissions(warehouse_id=warehouse.id).access_control_list
    matches = [row for row in acl if row.group_name == name]
    if len(matches) != 1 or matches[0].service_principal_name or matches[0].user_name:
        return False
    rights = matches[0].all_permissions
    return bool(rights and len(rights) == 1 and not rights[0].inherited and not rights[0].inherited_from_object
                and rights[0].permission_level.value == "CAN_USE")


def assigned(ws, group_id, name):
    """Never replace an assignment, including an existing administrator role."""
    page = ws.api_client.do("GET", _ASSIGNMENTS)
    if page.get("next_page_token") or page.get("has_more") or not isinstance(page.get("permission_assignments"), list):
        raise CliError(_CHANGED)
    matches = []
    for row in page["permission_assignments"]:
        principal = row["principal"]
        if str(principal["principal_id"]) == group_id or name in (principal.get("group_name"), principal.get("display_name")):
            matches.append(row)
    try:
        visible = ws.groups.get(id=group_id)
    except NotFound:
        if matches:
            raise CliError(_CHANGED) from None
        return False
    if (
        len(matches) != 1 or str(matches[0]["principal"]["principal_id"]) != group_id
        or matches[0].get("permissions") != ["USER"] or matches[0].get("error")
        or matches[0]["principal"].get("user_name") or matches[0]["principal"].get("service_principal_name")
        or matches[0]["principal"].get("group_name", name) != name
        or matches[0]["principal"].get("display_name", name) != name
        or visible.id != group_id or visible.display_name != name or visible.roles or visible.members or visible.groups
        or any(e.value not in ("workspace-access", "databricks-sql-access") for e in visible.entitlements or [])
    ):
        raise CliError(_CHANGED)
    return True


class _Assignment(_WorkspaceAdapter):
    """Accept exactly one reviewed USER assignment. Keep the SDK read-only otherwise."""

    _expected = None

    def _allow(self, request):
        if request.method == "GET":
            return True
        expected, self._expected = self._expected, None
        if not expected or request.method != "PUT" or request.url != expected[0]:
            return False
        if request.headers.get("X-Databricks-Workspace-Id") != expected[1]:
            return False
        raw = request.body
        if isinstance(raw, str):
            raw = raw.encode()
        return isinstance(raw, bytes) and _object(raw) == {"permissions": ["USER"]}

    def assign(self, ws, group_id, workspace):
        path = f"{_ASSIGNMENTS}/principals/{group_id}"
        self._expected = (ws.config.host + path, workspace)
        try:
            reply = ws.api_client.do("PUT", path, body={"permissions": ["USER"]},
                                     headers={"X-Databricks-Workspace-Id": workspace})
            if not isinstance(reply, dict) or reply.get("error") or reply.get("error_code"):
                raise CliError(_UNKNOWN)
        except Exception:
            raise CliError(_UNKNOWN) from None
        finally:
            self._expected = None


def _inspect(ws, client, study, access):
    from .design import (
        READER_NOTICES, RESTRICTED_MODES, _review_mode, default_reader_mode, metastore_blocked, metastore_message,
        reader_flags, require_protected_study,
    )
    from .reader_plan import _privileges
    from .reader_request import _require_operator

    if metastore_blocked(access):
        raise CliError(metastore_message(study))
    mode = _review_mode(access, study)
    if access.get("broadMetastoreOwner") and access.get("state") == "missing":
        require_protected_study(study)
    ctx = client.get("/api/cc/context")
    target, catalog = ctx["target"], ctx["catalog"]
    sid = study_id(study["study_id"])
    execution = (study.get("purpose_brief") or {}).get("execution") or {}
    service = {"codex": "coding_astra", "claude-code": "coding_default"}.get(execution.get("harness"))
    model = f"{catalog}.cap_gateway.{service}"
    route = ("openai/" if service == "coding_astra" else "anthropic/") + model
    if (
        not service or execution.get("kind") != "data" or execution.get("verification") != "live_workspace"
        or not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", target) or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,254}", catalog)
        or ctx["workspaceId"] != client.workspace_id or ctx["user"].lower() != client.user
        or study.get("owner_user", "").lower() != client.user
        or access.get("studyId") != sid or access.get("revision") != study["revision_num"]
        or access.get("state") not in ("missing", "available", "approved", "blocked", "attention", "released")
    ):
        raise CliError(_CHANGED)
    plan = study.get("arms_plan") or access.get("plan") or {}
    if access["state"] == "missing":
        if access.get("modelPolicy") != "enabled" or access["registration"]["model"] != route:
            raise CliError("Check the approved reader model opt-in first.")
    elif plan.get("current_model") != route or not plan.get("arms", [{}])[0].get("reader_pair"):
        raise CliError(_CHANGED)
    _require_operator(ws, client, target)
    name = f"cap-study-model-{client.workspace_id}-{target}-{service}"
    groups = ws.api_client.do("GET", _ACCOUNT_GROUPS,
                              query={"filter": f'displayName eq "{name}"', "attributes": "id,displayName"})
    if (len(groups.get("Resources", [])) != 1 or groups.get("totalResults", 1) != 1
            or groups.get("startIndex", 1) != 1 or groups.get("next_page_token") or groups.get("has_more")):
        raise CliError("Check that the dedicated group exists in this account.")
    entry = groups["Resources"][0]
    group_id = entry["id"]
    if entry["displayName"] != name or not re.fullmatch(r"[1-9][0-9]{0,18}", group_id):
        raise CliError(_CHANGED)
    group = ws.api_client.do("GET", _ACCOUNT_GROUPS + "/" + group_id)
    if group.get("displayName") != name or group.get("id") != group_id or any(
        group.get(k, []) != [] for k in ("members", "groups", "roles", "entitlements")
    ):
        raise CliError("Use the existing empty, isolated model group. Review its membership before continuing.")
    if _privileges(ws, "model_service", model, name, direct=True) != {"EXECUTE"}:
        raise CliError("Confirm the kit's dedicated model grant and service availability.")
    return {
        "workspace": client.workspace_id, "studyId": sid, "revision": study["revision_num"],
        "groupName": name, "groupId": group_id, "permission": "USER",
        "assigned": assigned(ws, group_id, name),
        **(reader_flags(mode) if mode == "controlledQuery" else {}),
        **({"visibilityScope": READER_NOTICES[mode]} if mode in RESTRICTED_MODES else {}),
        **({"defaultForProtectedQuestions": READER_NOTICES[default_reader_mode(study, access)]}
           if access["state"] == "missing" and access.get("protectedGrading") is True else {}),
    }


def connect(args, client, study, access):
    sid = study_id(study["study_id"])
    path = "/api/cc/studies/" + sid
    with _sdk_call(), closing(_Assignment()) as adapter:
        ws = _workspace(args.profile, adapter)
        before = _inspect(ws, client, study, access)
        if not before["assigned"]:
            pause = review(
                args, "Assign this empty group to the workspace as USER. The assignment persists. "
                "Future members inherit workspace access. No members, data privileges or trials are added.",
                before, "connect group " + before["groupId"],
            )
            if pause:
                return pause
            current = checked_study(client.get(path), sid, study["revision_num"])
            if current != study or _inspect(ws, client, current, client.get(path + "/reader-access")) != before:
                raise CliError(_CHANGED)
            adapter.assign(ws, before["groupId"], before["workspace"])
            for delay in (0, 1, 2, 4, 8):
                if delay:
                    time.sleep(delay)
                try:
                    if _inspect(ws, client, study, access) == {**before, "assigned": True}:
                        break
                except CliError:
                    pass
            else:
                raise CliError(_UNKNOWN)
        return {"state": "assigned", "studyId": sid, "workspaceId": client.workspace_id,
                "next": "Check the installed warehouse policy and reader access. No study was launched."}
