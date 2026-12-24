"""Workspace-only changes for a single approved data measurement.

Used only by the operator-owned access Job. Never import this in the assistant,
the Harbor process or the Sandbox. Record owned changes before handing off.
Never replace an ACL, guess ownership by name, or delete an account principal.
"""
from __future__ import annotations

import contextlib
import time
from collections.abc import Callable
from uuid import uuid4

from databricks.sdk.errors import BadRequest, NotFound, PermissionDenied, Unauthenticated
from databricks.sdk.service import catalog, iam, sql
from google.protobuf.timestamp_pb2 import Timestamp

from cap_harbor import reader_policy as policy
from cap_harbor.reader_policy import ReaderError, Request, require

_GROUPS = "/api/2.0/account/scim/v2/Groups/"
_UC = "/api/2.1/unity-catalog/"
_PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp"


def _uc(w, kind, name, app_id, *, effective=False):
    endpoint = "effective-permissions" if effective else "permissions"
    result = w.api_client.do("GET", f"{_UC}{endpoint}/{kind}/{name}", query={"principal": app_id})
    require(isinstance(result, dict) and not result.get("next_page_token"), "access")
    grants = set()
    for assignment in result.get("privilege_assignments", []):
        if not effective and assignment["principal"] != app_id:
            continue
        for item in assignment["privileges"]:
            grants.add(item["privilege"] if effective else item)
    return grants


def _change(w, kind, name, app_id, privilege, *, add, acknowledged=None):
    # Never issue direct model grants. Only the normal model deployment
    # may give the dedicated group EXECUTE or take it away on a kill.
    require((kind, privilege) in {("catalog", "USE_CATALOG"), ("schema", "USE_SCHEMA"),
                                  ("secret", "READ_SECRET")})
    w.api_client.do("PATCH", f"{_UC}permissions/{kind}/{name}",
                    body={"changes": [{"principal": app_id, "add" if add else "remove": [privilege]}]})
    if acknowledged:
        acknowledged()
    require((privilege in _uc(w, kind, name, app_id)) == add, "access" if add else "cleanup")


def _warehouse(w, warehouse_id, app_id, *, effective=False, groups=()):
    acl = w.warehouses.get_permissions(warehouse_id=warehouse_id).access_control_list
    require(isinstance(acl, list) and acl, "warehouse")
    permissions = [p for entry in acl if entry.service_principal_name == app_id or (effective and entry.group_name in groups)
                   for p in entry.all_permissions]
    return {p.permission_level.value for p in permissions if effective or not p.inherited}


def _set_warehouse(w, warehouse_id, app_id, *, add, acknowledged=None):
    # PATCH with a single principal, never SET. An omitted level removes
    # that direct ACL. Refuse drift to a different level before removal.
    change = sql.WarehouseAccessControlRequest(service_principal_name=app_id,
                                              permission_level=sql.WarehousePermissionLevel.CAN_USE if add else None)
    w.warehouses.update_permissions(warehouse_id=warehouse_id, access_control_list=[change])
    if acknowledged:
        acknowledged()
    require(_warehouse(w, warehouse_id, app_id) == ({"CAN_USE"} if add else set()), "warehouse" if add else "cleanup")


def _in_group(w, group_id, name, member):
    require(policy.ID.fullmatch(group_id) and policy.ID.fullmatch(member))
    group = w.api_client.do("GET", _GROUPS + group_id)
    require(group["id"] == group_id and group["displayName"] == name and not group.get("roles")
            and not group.get("groups") and not group.get("entitlements"), "isolation")
    return any(m["value"] == member for m in group.get("members", []))


def _membership(w, group_id, member, *, add):
    require(policy.ID.fullmatch(group_id) and policy.ID.fullmatch(member))
    op = ({"op": "add", "path": "members", "value": [{"value": member}]} if add else
          {"op": "remove", "path": f'members[value eq "{member}"]'})
    w.api_client.do("PATCH", _GROUPS + group_id, body={"schemas": [_PATCH], "Operations": [op]})


def _verify_sp(principal, name, excluded):
    require(principal.active is True and principal.display_name == name and policy.ID.fullmatch(principal.id)
            and policy.is_uuid(principal.application_id) and principal.application_id not in excluded
            and not principal.roles and not any((g.display or "").lower() == "admins" for g in principal.groups or []),
            "reader")


def _scope(req, model):
    require(model in (f"openai/{req.catalog}.cap_gateway.coding_astra", f"anthropic/{req.catalog}.cap_gateway.coding_default"))
    return {
        "catalog": ("catalog", req.catalog, "USE_CATALOG"),
        "schema": ("schema", f"{req.catalog}.cap_gateway", "USE_SCHEMA"),
        "model": ("model_service", model.split("/")[1], "EXECUTE"),
    }


def model_group(w, req, model, kit_folder, runner):
    """Use only a registered, kill-controlled reader group for a published service."""
    import yaml
    from databricks.sdk.service.workspace import ExportFormat

    from cap_harbor import plain_yaml

    require(kit_folder.startswith("/Workspace/") and not {"..", "Shared"} & set(kit_folder.split("/")), "model")
    with w.workspace.download(kit_folder + "/.cap-deploy/install.json", format=ExportFormat.SOURCE) as f:
        record = policy.decode(f.read(65537))
    digest = record["inputs_digest"]
    require(record["status"] == "finished" and record["environment"] == req.env and policy.PIN.fullmatch(digest), "model")
    base = f"/Volumes/{req.catalog}/cap_ops/inputs/{req.env}/{digest}/"
    manifest = policy.read(w, base + "INPUTS", limit=8 << 20)
    require(policy.sha(manifest) == digest, "model")

    def installed(name):
        path = f"config/{req.env}/{name}"
        content = policy.read(w, base + path, limit=1 << 20)
        require(manifest.splitlines().count(f"100644 {policy.sha(content)} {path}".encode()) == 1, "model")
        return content.decode("utf-8")

    kit_text = installed("kit.yaml")
    require(not plain_yaml.problems(kit_text), "model")
    kit = yaml.safe_load(kit_text)
    leaf = model.split(".")[-1]
    name = f"cap-study-model-{w.get_workspace_id()}-{req.env}-{leaf}"
    tf = kit["terraform"]
    pilots = tf.get("pilot_model_service_users", {})
    enabled = tf.get("study_reader_model_services", [])
    require(kit["catalog"] == req.catalog and str(kit["workspace_id"]) == str(w.get_workspace_id())
            and isinstance(enabled, list) and leaf in enabled and set(enabled) <= {"coding_astra", "coding_default"}
            and leaf not in pilots and leaf not in tf.get("developer_owned_model_services", [])
            and name not in tf["model_service_users"] and all(name not in principals for principals in pilots.values()), "model")
    disabled = policy.decode(installed("kill-switch.json"))["killed_model_services"]
    config = policy.decode(installed("coding-agent-config.json"))
    harness = "CODING_AGENT_CODEX" if leaf == "coding_astra" else "CODING_AGENT_CLAUDE_CODE"
    agent, = (a for a in config["enabled_agents"] if a.get("agent") == harness)
    names = {model, model.split("/")[1], leaf}
    offered = agent["config"]["models"]["model_services"]
    require(isinstance(disabled, list) and names.isdisjoint(disabled) and isinstance(offered, list)
            and not names.isdisjoint(offered), "model")
    group, = w.api_client.do("GET", _GROUPS.rstrip("/"),
                             query={"filter": f'displayName eq "{name}"', "attributes": "id,displayName"})["Resources"]
    require(group["displayName"] == name and policy.ID.fullmatch(group["id"]), "model")
    _, resource, _ = _scope(req, model)["model"]
    require(_uc(w, "model_service", resource, name) == {"EXECUTE"} and
            "EXECUTE" in _uc(w, "model_service", resource, runner), "model")
    return {"id": group["id"], "name": name}


class WorkspaceAccess:
    """A serial controller owns this journal. No secret bytes enter it."""

    def __init__(self, w, req: Request, lease: dict, persist: Callable[[], None], *, excluded, eval_id, warehouse_id):
        self.w, self.req, self.lease, self.persist = w, req, lease, persist
        self.excluded = set(excluded)
        self.reserved = frozenset(self.excluded)
        self.eval_id = eval_id
        self.warehouse_id = warehouse_id

    @contextlib.contextmanager
    def _mutation(self, item, operation):
        item["pending"] = operation
        self.persist()
        try:
            yield
        except (BadRequest, NotFound, PermissionDenied, Unauthenticated):
            # A rejected mutation leaves nothing to undo. An ambiguous
            # response (timeout, connection loss, server error) stays open.
            if item["pending"] == operation:
                item["pending"] = None
                self.persist()
            raise ReaderError({"warehouse": "warehouse", "model": "model",
                               "credential": "reader", "identity": "reader"}.get(operation, "access")) from None

    def _principal(self, spec, item, index):
        w = self.w
        if "application_id" in spec:
            app_id = spec["application_id"]
            require(policy.is_uuid(app_id) and app_id not in self.excluded
                    and not spec["label"].lower().startswith(("cap-", "databricks", "app-")), "reader")
            sp, = w.service_principals.list(filter=f'applicationId eq "{app_id}"')
            sp = w.service_principals.get(id=sp.id)
            _verify_sp(sp, spec["label"], self.excluded)
            require(sp.application_id == app_id, "reader")
        else:
            # An explicit opt-in temporary data group is prepared by the
            # data owner. The controller cannot grant data privileges.
            group_id = spec["temporary_group_id"]
            group_name = f"cap-study-data-{self.lease['workspace']}-{self.req.study}-{index}"
            name = f"cap-study-run-{self.req.run}-{index}-{uuid4().hex}"
            item.update(temporary=True, name=name)
            with self._mutation(item, "identity"):
                sp = w.service_principals.create(display_name=name, active=True,
                                                entitlements=[iam.ComplexValue(value=v) for v in ("workspace-access", "databricks-sql-access")])
            _verify_sp(sp, name, self.excluded)
            item.update(id=sp.id, app=sp.application_id, pending=None)
            self.persist()
            require(not _in_group(w, group_id, group_name, sp.id), "isolation")
            item.update(group_id=group_id, group_name=group_name)
            self.persist()
            _membership(w, group_id, sp.id, add=True)
            require(_in_group(w, group_id, group_name, sp.id), "access")
        item.update(id=sp.id, app=sp.application_id, name=sp.display_name)
        self.persist()
        self.excluded.add(sp.application_id)
        actual = w.service_principals.get(id=sp.id)
        _verify_sp(actual, sp.display_name, self.reserved)
        require(actual.application_id == sp.application_id, "reader")
        return {g.display for g in actual.groups or [] if g.display} | {"users", "account users"}

    def _credential(self, index, item):
        """Make a short-lived M2M credential only in the workspace. Never log SDK bodies."""
        w = self.w
        secret = self.req.secret(index)
        lifetime = self.lease["expires"] - int(time.time()) - 10
        require(lifetime > 0, "timeout")
        with self._mutation(item, "credential"):
            created = w.service_principal_secrets_proxy.create(service_principal_id=item["id"], lifetime=f"{lifetime}s",
                                                              scopes=list(policy.READER_SCOPES))
        require(created.id and created.secret, "reader")
        item.update(credential=created.id, pending=None)
        self.persist()
        require(set(created.scopes or []) == set(policy.READER_SCOPES), "reader")
        expiry = Timestamp()
        expiry.FromJsonString(created.expire_time)
        require(time.time() < expiry.seconds <= self.lease["expires"], "timeout")
        marker = "Studio access " + self.req.run + " " + str(index) + " " + uuid4().hex
        item["marker"] = marker
        self.persist()
        w.secrets_uc.create_secret(catalog.Secret(name=secret.split(".")[-1], catalog_name=self.req.catalog,
                                                 schema_name="cap_evals", value=created.secret, expire_time=expiry, comment=marker))
        _change(w, "secret", secret, self.eval_id, "READ_SECRET", add=True)

    def provision(self, profile):
        """Diagnose both sides. Add only missing grants for the single approved service."""
        w = self.w
        policy.live(w)
        require(profile["warehouse_id"] == self.warehouse_id and
                w.warehouses.get(id=self.warehouse_id).name == "cap-evals", "warehouse")
        require(not self.lease["items"] and self.lease["expires"] <= profile["expires_at"])
        scope = _scope(self.req, profile["model"])
        role = profile["model_group"]
        require(role["name"] == f"cap-study-model-{self.lease['workspace']}-{self.req.env}-{profile['model'].split('.')[-1]}"
                and policy.ID.fullmatch(role["id"]), "model")
        memberships = {}
        for index, spec in enumerate(profile["readers"]):
            item = {"added": [], "pending": None}
            self.lease["items"].append(item)
            memberships[index] = self._principal(spec, item, index)
            app_id = item["app"]
            levels = _warehouse(w, self.warehouse_id, app_id, effective=True, groups=memberships[index])
            require(levels <= {"CAN_USE"}, "warehouse")
            missing = [] if levels else ["warehouse"]
            for key, (kind, resource, privilege) in scope.items():
                have = _uc(w, kind, resource, app_id, effective=True)
                require(not (have & {"MANAGE", "ALL_PRIVILEGES"}), "isolation")
                # A pre-existing independent permission could outlive a
                # service kill. Preserve it and decline this reader.
                require(key != "model" or "EXECUTE" not in have, "model")
                if privilege not in have:
                    require(privilege not in _uc(w, kind, resource, app_id), "access")
                    missing.append(key)
            item["needed"] = missing
            self.persist()

        for index, item in enumerate(self.lease["items"]):
            app_id = item["app"]
            for key in item["needed"]:
                require(time.time() < self.lease["expires"], "timeout")
                # Never confuse the on-disk intent with a receipt. A lost
                # mutation response goes to review, not blanket revocation.
                def acknowledged():
                    item["added"].append(key)
                    item["pending"] = None
                    self.persist()

                if key == "warehouse":
                    require(not _warehouse(w, self.warehouse_id, app_id, effective=True, groups=memberships[index]), "warehouse")
                    with self._mutation(item, key):
                        _set_warehouse(w, self.warehouse_id, app_id, add=True, acknowledged=acknowledged)
                elif key == "model":
                    # The group loses EXECUTE automatically when the model
                    # is killed, including while this lease is active.
                    require(not _in_group(w, role["id"], role["name"], item["id"]), "model")
                    require("EXECUTE" not in _uc(w, "model_service", scope["model"][1], app_id, effective=True), "model")
                    require(_uc(w, "model_service", scope["model"][1], role["name"]) == {"EXECUTE"}, "model")
                    item["model_group"] = role
                    with self._mutation(item, key):
                        _membership(w, role["id"], item["id"], add=True)
                        acknowledged()
                    require(_in_group(w, role["id"], role["name"], item["id"]), "model")
                else:
                    kind, name, privilege = scope[key]
                    require(privilege not in _uc(w, kind, name, app_id), "access")
                    with self._mutation(item, key):
                        _change(w, kind, name, app_id, privilege, add=True, acknowledged=acknowledged)
            # Wait briefly for group propagation. A disabled or unresolved
            # service is never repaired with a direct grant.
            for attempt in range(8):
                if "EXECUTE" in _uc(w, "model_service", scope["model"][1], app_id, effective=True):
                    break
                if attempt == 7:
                    raise ReaderError("model")
                time.sleep(2)
            self._credential(index, item)

    def _remove_secret(self, index, item):
        w = self.w
        name = self.req.secret(index)
        try:
            saved = w.secrets_uc.get_secret(name, include_value=False)
        except NotFound:
            return
        require(saved.comment == item["marker"] and saved.full_name == name, "cleanup")
        w.secrets_uc.delete_secret(name)
        try:
            w.secrets_uc.get_secret(name, include_value=False)
        except NotFound:
            return
        raise ReaderError("cleanup")

    def _revoke(self, item):
        proxy = self.w.service_principal_secrets_proxy
        if item["credential"] in {s.id for s in proxy.list(item["id"])}:
            proxy.delete(service_principal_id=item["id"], secret_id=item["credential"])
        require(item["credential"] not in {s.id for s in proxy.list(item["id"])}, "cleanup")

    def _remove_group(self, item):
        args = (item["group_id"], item["group_name"], item["id"])
        if _in_group(self.w, *args):
            _membership(self.w, item["group_id"], item["id"], add=False)
        require(not _in_group(self.w, *args), "cleanup")

    def _disable(self, item):
        require(item.get("temporary") and item["name"].startswith(f"cap-study-run-{self.req.run}-"), "cleanup")
        sp = self.w.service_principals.get(id=item["id"])
        require(sp.application_id == item["app"] and sp.display_name == item["name"], "cleanup")
        if sp.active is not False:
            # SDK 0.168.0 Patch.as_dict omits a boolean False. Keep the
            # workspace SCIM endpoint and send the required boolean explicitly.
            self.w.api_client.do("PATCH", f"/api/2.0/preview/scim/v2/ServicePrincipals/{item['id']}",
                                 body={"schemas": [_PATCH], "Operations": [{"op": "replace", "path": "active", "value": False}]})
        require(self.w.service_principals.get(id=sp.id).active is False, "cleanup")

    def _remove_grant(self, key, item):
        app = item["app"]
        removals = item.setdefault("removals", {})

        def issued():
            # Persist BEFORE sending. A crash, lost response or failed
            # readback cannot authorize revocation of a later admin grant.
            require(key not in removals, "cleanup")
            removals[key] = "sent"
            self.persist()

        def acknowledged():
            removals[key] = "acknowledged"
            self.persist()

        if key == "warehouse":
            levels = _warehouse(self.w, self.warehouse_id, app)
            if levels:
                require(levels == {"CAN_USE"}, "cleanup")
                issued()
                _set_warehouse(self.w, self.warehouse_id, app, add=False, acknowledged=acknowledged)
        elif key == "model":
            role = item["model_group"]
            args = (role["id"], role["name"], item["id"])
            if _in_group(self.w, *args):
                issued()
                _membership(self.w, role["id"], item["id"], add=False)
                acknowledged()
                require(not _in_group(self.w, *args), "cleanup")
        else:
            kind, name, privilege = _scope(self.req, self.lease["model"])[key]
            if privilege in _uc(self.w, kind, name, app):
                issued()
                _change(self.w, kind, name, app, privilege, add=False, acknowledged=acknowledged)

    def release(self):
        """Try every independent removal. A retry never replays a completed removal."""
        policy.live(self.w)
        incomplete = False
        for index, item in enumerate(self.lease["items"]):
            if item.get("pending"):
                incomplete = True
            if not item.get("id"):
                continue
            app = item["app"]
            require(policy.is_uuid(app) and app not in self.reserved and policy.ID.fullmatch(item["id"]), "cleanup")
            actions = [
                ("credential", lambda: self._revoke(item)),
                ("marker", lambda: self._remove_secret(index, item)),
                ("group_id", lambda: self._remove_group(item)),
                ("temporary", lambda: self._disable(item)),
            ]
            for key, undo in actions:
                if item.get(key):
                    try:
                        undo()
                        if key == "temporary":
                            item["deactivated"] = True
                        del item[key]
                        self.persist()
                    except Exception:
                        incomplete = True
            for key in list(reversed(item["added"])):
                try:
                    self._remove_grant(key, item)
                    item["added"].remove(key)
                    self.persist()
                except Exception:
                    incomplete = True
        require(not incomplete, "cleanup")
