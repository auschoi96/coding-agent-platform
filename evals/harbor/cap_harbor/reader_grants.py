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

from databricks.sdk.errors import BadRequest, DeadlineExceeded, NotFound, PermissionDenied, Unauthenticated
from databricks.sdk.service import catalog, iam, sql
from google.protobuf.timestamp_pb2 import Timestamp

from cap_harbor import reader_policy as policy
from cap_harbor.reader_policy import ReaderError, Request, require

_GROUPS = "/api/2.0/account/scim/v2/Groups/"
_UC = "/api/2.1/unity-catalog/"
_PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp"
_ASSIGNMENT_SECONDS = 30
_PROPAGATION_SECONDS = 120
_WITHDRAWAL_SECONDS = 360


def _assignments(w, kind, name, principal, effective):
    endpoint = "effective-permissions" if effective else "permissions"
    query = {"principal": principal} if principal is not None else {}
    result = w.api_client.do("GET", f"{_UC}{endpoint}/{kind}/{name}", query=query)
    require(isinstance(result, dict) and not result.get("next_page_token") and not result.get("has_more"), "access")
    rows = result.get("privilege_assignments", [])
    if kind in ("model_service", "metastore"):
        issue = "model" if kind == "model_service" else "isolation"
        require(result.keys() <= {"privilege_assignments", "next_page_token", "has_more"} and isinstance(rows, list)
                and all(isinstance(row, dict) and isinstance(row.get("principal"), str) and row["principal"]
                        and isinstance(row.get("privileges"), list) for row in rows), issue)
        if kind == "metastore":
            # A filtered metastore response can still include the universal
            # account assignment. Keep it in the same least-privilege check.
            require(len({r["principal"].lower() for r in rows}) == len(rows), issue)
            if not effective:
                require(all(r["principal"] == principal or (r["principal"] == "account users" and r["privileges"])
                            for r in rows), issue)
        elif not effective:
            require(len(rows) <= 1 and all(row["principal"] == principal for row in rows), issue)
        if not effective:
            require(all(len(set(row["privileges"])) == len(row["privileges"]) for row in rows), issue)
    return rows


def _uc(w, kind, name, app_id, *, effective=False, group=None):
    grants = set()
    for assignment in _assignments(w, kind, name, app_id, effective):
        if not effective and assignment["principal"] != app_id and kind != "metastore":
            continue
        for item in assignment["privileges"]:
            if kind == "model_service" and group and item["privilege"] == "EXECUTE":
                # A parent grant or a different group can survive a service kill.
                require(assignment["principal"] in (app_id, group)
                        and not {"inherited_from_name", "inherited_from_type"} & item.keys(), "execution")
            grants.add(item["privilege"] if effective else item)
    return grants


def _service(w, model, group, metastore_id):
    # Ownership need not appear as an explicit grant.
    service = "model-services/" + model
    record = w.ai_gateway.get_model_service(name=service)
    require(record.name == service and record.metastore_id == metastore_id
            and record.effective_owner and record.effective_owner == record.effective_owner.strip()
            and record.effective_owner.lower() != group.lower(), "model")
    return record


def _metastore_reader(w, store, role, app, identities, *, groups, restricted):
    """Ownership can apply through the planned model group even before the reader joins."""
    store_id, owner = store
    if owner is not None:
        if owner.lower() == "account users":
            require(restricted is True, "metastore")
        else:
            require(owner.lower() not in identities | {role["name"].lower(), role["id"]}, "isolation")
    _metastore_grants(w, store_id, app, groups)


def _metastore_grants(w, store_id, principal, groups=()):
    # A restricted Sandbox never excuses a delegated metastore privilege.
    # Only effective responses may attribute an inherited grant to one
    # of this reader's confirmed memberships. A label alone cannot qualify.
    memberships = {g.lower() for g in groups}
    rows = _assignments(w, "metastore", store_id, principal, True)
    require(all(r["principal"] == principal or (
        (r["principal"] == "account users" or r["principal"].lower() in memberships) and r["privileges"]
    ) for r in rows), "isolation")
    effective = {item["privilege"] for r in rows for item in r["privileges"]}
    direct = _uc(w, "metastore", store_id, principal)
    require(direct <= effective <= {"USE_MARKETPLACE_ASSETS"}, "isolation")


def _metastore_groups(w, store_id, role, memberships):
    # A reader filter can omit group grants. Check each account principal once
    # per pass, including the prospective membership. "users" is workspace-only.
    groups = {"account users", role["name"]}.union(*memberships) - {"users"}
    for name in sorted(groups):
        _metastore_grants(w, store_id, name)


def _model_groups(w, model, group, readers):
    # Principal filters need not expand memberships. Check both readers' other
    # groups against one effective ACL for this service, including parent grants.
    names = [{name.lower() for name in memberships} for memberships in readers]
    found = False
    for row in _assignments(w, "model_service", model, None, True):
        principal = row["principal"].lower()
        for item in row["privileges"]:
            if item["privilege"] == "READ_METADATA":
                continue
            if principal == group.lower():
                require(not found and row["principal"] == group and item == {"privilege": "EXECUTE"}, "model")
                found = True
            affected = [side for side, groups in zip(policy.SIDES, names) if principal in groups]
            if affected:
                raise ReaderError("execution", affected[0] if len(affected) == 1 else None)
    # A missing or partial ACL cannot rule out alternate groups.
    require(found, "model")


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


def _warehouse_acl(w, warehouse_id):
    acl = w.warehouses.get_permissions(warehouse_id=warehouse_id).access_control_list
    require(isinstance(acl, list) and acl, "warehouse")
    return acl


def _warehouse(w, warehouse_id, app_id, *, effective=False, groups=()):
    levels = set()
    for entry in _warehouse_acl(w, warehouse_id):
        if entry.service_principal_name == app_id or (effective and entry.group_name in groups):
            require(entry.all_permissions, "warehouse")
            for permission in entry.all_permissions:
                require(permission.permission_level is not None, "warehouse")
                if effective or not (permission.inherited or permission.inherited_from_object):
                    levels.add(permission.permission_level.value)
    return levels


def _group_warehouse(w, warehouse_id, name):
    # A reader's other grants, or an inherited permission, cannot stand
    # in for the single direct ACL provisioned by the kit.
    matches = [entry for entry in _warehouse_acl(w, warehouse_id) if entry.group_name == name]
    require(len(matches) == 1 and not matches[0].service_principal_name and not matches[0].user_name, "warehouse")
    permissions = matches[0].all_permissions
    require(permissions and len(permissions) == 1
            and permissions[0].permission_level == sql.WarehousePermissionLevel.CAN_USE
            and not permissions[0].inherited and not permissions[0].inherited_from_object, "warehouse")


def _remove_legacy_warehouse(w, warehouse_id, app_id, acknowledged):
    # Only a journal from an older controller can own a direct reader ACL.
    change = sql.WarehouseAccessControlRequest(service_principal_name=app_id)
    w.warehouses.update_permissions(warehouse_id=warehouse_id, access_control_list=[change])
    acknowledged()
    require(not _warehouse(w, warehouse_id, app_id), "cleanup")


def _account_members(w, group_id, name):
    require(policy.ID.fullmatch(group_id))
    group = w.api_client.do("GET", _GROUPS + group_id)
    require(group["id"] == group_id and group["displayName"] == name and not group.get("roles")
            and not group.get("groups") and not group.get("entitlements")
            and not group.get("next_page_token") and not group.get("has_more"), "isolation")
    members = {m["value"] for m in group.get("members", [])}
    require(all(isinstance(member, str) and policy.ID.fullmatch(member) for member in members), "isolation")
    return members


def _in_group(w, group_id, name, member):
    require(policy.ID.fullmatch(member))
    return member in _account_members(w, group_id, name)


def _group_members(w, role):
    """A name alone cannot bind a workspace ACL to an account group."""
    account = _account_members(w, role["id"], role["name"])
    # Match the terminal's USER assignment check. Workspace SCIM visibility
    # by itself does not exclude an ADMIN assignment.
    page = w.api_client.do("GET", "/api/2.0/preview/permissionassignments")
    require(isinstance(page, dict) and not page.get("next_page_token") and not page.get("has_more")
            and isinstance(page.get("permission_assignments"), list), "model")
    assigned = False
    for row in page["permission_assignments"]:
        principal = row["principal"]
        same_id = str(principal["principal_id"]) == role["id"]
        if same_id or role["name"] in (principal.get("group_name"), principal.get("display_name")):
            require(same_id and not assigned and row.get("permissions") == ["USER"] and not row.get("error")
                    and not principal.get("user_name") and not principal.get("service_principal_name")
                    and principal.get("group_name", role["name"]) == role["name"]
                    and principal.get("display_name", role["name"]) == role["name"], "model")
            assigned = True
    if not assigned:
        return None
    try:
        group = w.groups.get(id=role["id"])
    except NotFound:
        return None  # The account group may still be awaiting workspace assignment.
    require(group.id == role["id"] and group.display_name == role["name"]
            and (not group.meta or group.meta.resource_type in (None, "Group"))
            and not group.roles and not group.groups
            and all(e.value in {"workspace-access", "databricks-sql-access"} for e in group.entitlements or []), "model")
    workspace = {member.value for member in group.members or []}
    require(all(isinstance(member, str) and policy.ID.fullmatch(member) for member in workspace), "model")
    return account, workspace


class _PendingMembership(ReaderError):
    """The approved membership has not reached both SCIM views yet."""


def _wait_for_model(check, seconds, expires=None):
    # One monotonic budget for both readers. Activation also has a wall-clock
    # cutoff. Withdrawal must still be verified after the lease has expired.
    default = "cleanup" if expires is None else "model"
    issue, side = default, None
    deadline = time.monotonic() + seconds
    delay = 3
    while (expires is None or time.time() < expires) and time.monotonic() < deadline:
        try:
            result = check()
            issue, side = default, None
        except _PendingMembership as exc:
            result, issue, side = None, exc.issue, exc.side
        except (DeadlineExceeded, TimeoutError):
            raise ReaderError(default) from None
        remaining = deadline - time.monotonic()
        if expires is not None:
            remaining = min(remaining, expires - time.time())
        if remaining <= 0:
            break
        if result is not None:
            return result
        time.sleep(min(delay, remaining))
        # The direct revocations have already run. Space out readbacks
        # while effective grants converge instead of replaying any change.
        if expires is None:
            delay = min(delay * 2, 20)
    raise ReaderError(issue, side)


def assigned_group(w, role, warehouse_id, expires):
    members = _wait_for_model(lambda: _group_members(w, role), _ASSIGNMENT_SECONDS, expires)
    _group_warehouse(w, warehouse_id, role["name"])
    return members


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


def _reader_step(index, fallback, check, *args):
    """Leave the handler before raising so SDK errors cannot follow the diagnostic."""
    try:
        return check(*args)
    except ReaderError as exc:
        fallback = exc.issue
    except Exception:
        pass
    raise ReaderError(fallback, policy.SIDES[index]) from None


def _reader_model(w, model, app, group=None):
    # A principal filter may omit group EXECUTE. It can still disqualify a
    # reader, as can a direct grant or inheritance from the catalog/schema.
    effective = _uc(w, "model_service", model, app, effective=True, group=group)
    direct = _uc(w, "model_service", model, app)
    allowed = {"READ_METADATA", "EXECUTE"} if group else {"READ_METADATA"}
    require(direct <= {"READ_METADATA"} and effective <= allowed, "execution" if group else "model")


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
    page = w.api_client.do("GET", _GROUPS.rstrip("/"),
                           query={"filter": f'displayName eq "{name}"', "attributes": "id,displayName"})
    require(page.get("totalResults", 1) == 1 and page.get("startIndex", 1) == 1
            and not page.get("has_more") and not page.get("next_page_token"), "model")
    group, = page["Resources"]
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
            issue = {"model": "membership", "credential": "credential", "identity": "identity"}
            raise ReaderError(issue.get(operation, "access")) from None

    def _principal(self, spec, item, index):
        w = self.w
        if "application_id" in spec:
            app_id = spec["application_id"]
            require(policy.is_uuid(app_id) and app_id not in self.excluded
                    and not spec["label"].lower().startswith(("cap-", "databricks", "app-")), "reader")
            match, = w.service_principals.list(filter=f'applicationId eq "{app_id}"')
            require(policy.ID.fullmatch(match.id) and match.application_id == app_id, "identity")
            sp = w.service_principals.get(id=match.id)
            _verify_sp(sp, spec["label"], self.excluded)
            require(sp.id == match.id and sp.application_id == app_id, "identity")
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
        require(all(other["id"] != sp.id for other in self.lease["items"][:-1]), "identity")
        return self._reader_groups(item, None if item.get("temporary") else sp)

    def _reader_groups(self, item, actual=None):
        if actual is None:
            actual = self.w.service_principals.get(id=item["id"])
            _verify_sp(actual, item["name"], self.reserved)
            require(actual.id == item["id"] and actual.application_id == item["app"], "identity")
        groups = {"users", "account users"}
        role = item.get("model_group")
        for membership in actual.groups or []:
            name = membership.display
            require(name and name == name.strip(), "identity")
            if name.lower() in {"users", "account users"}:
                continue
            if role and name == role["name"]:
                # Both authoritative views are checked separately during propagation.
                require(membership.value == role["id"], "identity")
            else:
                require(_in_group(self.w, membership.value, name, actual.id), "identity")
            groups.add(name)
        if item.get("temporary"):
            require(_in_group(self.w, item["group_id"], item["group_name"], actual.id), "identity")
            groups.add(item["group_name"])
        return groups

    def _check_lease(self, profile):
        flags = policy.reader_flags(profile)
        for key, enabled in (("restricted_sandbox", flags["restricted"]), ("controlled_query", flags["controlled"]),
                             ("synthetic", flags["synthetic"]),
                             ("protected_grading", "grading" in profile)):
            require(self.lease.get(key) is True if enabled else key not in self.lease, "sandbox_scope")
        require(profile["workspace_id"] == self.lease["workspace"] and profile["model"] == self.lease["model"]
                and len(profile["readers"]) == 2, "isolation")
        store = profile.get("verified_store")
        require(isinstance(store, tuple) and len(store) == 2 and policy.is_uuid(store[0]), "isolation")

    def _check_reader(self, profile, index, item, groups, model_owner):
        app = item["app"]
        require(profile["readers"][index].get("application_id", app) == app, "identity")
        identities = {app, item["id"], item["name"].lower(), *(g.lower() for g in groups)}
        _metastore_reader(self.w, profile["verified_store"], profile["model_group"], app, identities, groups=groups,
                          restricted=profile.get("restricted_sandbox", False))
        if model_owner in identities:
            raise ReaderError("execution", policy.SIDES[index])

    def revalidate(self, profile):
        """Recheck both journaled identities after propagation and before activation."""
        self._check_lease(profile)
        role = profile["model_group"]
        store = policy.reader_metastore(self.w, self.lease["workspace"], restricted=profile.get("restricted_sandbox", False))
        # A changed binding invalidates this lease, even when broad ownership was removed.
        require((store.metastore_id, store.owner) == profile["verified_store"], "isolation")
        model = _scope(self.req, profile["model"])["model"][1]
        owner = _service(self.w, model, role["name"], store.metastore_id).effective_owner.lower()
        require(len(self.lease["items"]) == 2, "identity")
        views = _group_members(self.w, role)
        require(views is not None and all(item["id"] in view for item in self.lease["items"] for view in views), "membership")
        memberships = []
        for index, item in enumerate(self.lease["items"]):
            require(item["model_group"] == role, "model")
            groups = _reader_step(index, "identity", self._reader_groups, item)
            self._check_reader(profile, index, item, groups, owner)
            memberships.append(groups)
        _metastore_groups(self.w, store.metastore_id, role, memberships)

    def _credential(self, index, item):
        """Make a short-lived M2M credential only in the workspace. Never log SDK bodies."""
        w = self.w
        secret = self.req.secret(index)
        scopes = policy.READER_SCOPES
        if self.lease.get("restricted_sandbox") is True:
            from cap_harbor.sandbox_identity import DRIVER_SCOPES

            scopes = DRIVER_SCOPES
        with self._mutation(item, "credential"):
            # Journal writes can take time. Compute the lifetime at issuance.
            lifetime = self.lease["expires"] - int(time.time()) - 10
            if lifetime <= 0:
                item["pending"] = None
                self.persist()
                raise ReaderError("timeout")
            created = w.service_principal_secrets_proxy.create(service_principal_id=item["id"], lifetime=f"{lifetime}s",
                                                              scopes=list(scopes))
        require(created.id and created.secret, "credential")
        item.update(credential=created.id, pending=None)
        self.persist()
        require(sorted(created.scopes or []) == sorted(scopes), "credential")
        expiry = Timestamp()
        expiry.FromJsonString(created.expire_time)
        require(time.time() < expiry.seconds and expiry.seconds + bool(expiry.nanos) <= self.lease["expires"], "timeout")
        item["credential_expires"] = expiry.seconds + bool(expiry.nanos)
        marker = "Studio access " + self.req.run + " " + str(index) + " " + uuid4().hex
        item["marker"] = marker
        self.persist()
        w.secrets_uc.create_secret(catalog.Secret(name=secret.split(".")[-1], catalog_name=self.req.catalog,
                                                 schema_name="cap_evals", value=created.secret, expire_time=expiry, comment=marker))
        _change(w, "secret", secret, self.eval_id, "READ_SECRET", add=True)

    def _join(self, item, role, acknowledged):
        item["model_group"] = role
        with self._mutation(item, "model"):
            _membership(self.w, role["id"], item["id"], add=True)
            item["model_unconfirmed"] = True
            acknowledged()

    def _propagated(self, role, model, groups):
        # Only retry SCIM visibility, never a changed ACL.
        w = self.w
        members = _group_members(w, role)
        if members is None:
            return None
        _group_warehouse(w, self.warehouse_id, role["name"])
        require(_uc(w, "model_service", model, role["name"]) == {"EXECUTE"}, "model")
        missing = [side for side, item in zip(policy.SIDES, self.lease["items"], strict=True)
                   if any(item["id"] not in view for view in members)]
        if missing:
            raise _PendingMembership("membership", missing[0] if len(missing) == 1 else None)
        _model_groups(w, model, role["name"], groups)
        for index, item in enumerate(self.lease["items"]):
            # Recheck the identity after propagation. Its own SCIM listing
            # can lag the two authoritative group views, but no other group
            # may have changed since the negative checks.
            current = _reader_step(index, "identity", self._reader_groups, item)
            if current - {role["name"]} != groups[index]:
                raise ReaderError("identity", policy.SIDES[index])
            _reader_step(index, "execution", _reader_model, w, model, item["app"], role["name"])
        return True

    def provision(self, profile):
        """Diagnose both sides. Add only missing grants for the single approved service."""
        w = self.w
        policy.live(w)
        require(profile["warehouse_id"] == self.warehouse_id, "warehouse")
        self._check_lease(profile)
        warehouse = w.warehouses.get(id=self.warehouse_id)
        require(warehouse.id == self.warehouse_id and warehouse.name == "cap-evals", "warehouse")
        require(not self.lease["items"] and self.lease["expires"] <= profile["expires_at"])
        scope = _scope(self.req, profile["model"])
        role = profile["model_group"]
        require(role["name"] == f"cap-study-model-{self.lease['workspace']}-{self.req.env}-{profile['model'].split('.')[-1]}"
                and policy.ID.fullmatch(role["id"]), "model")
        expires = self.lease["expires"]
        model = scope["model"][1]
        original = assigned_group(w, role, self.warehouse_id, expires)
        require(_uc(w, "model_service", model, role["name"]) == {"EXECUTE"}, "model")
        owner = _service(w, model, role["name"], profile["verified_store"][0]).effective_owner.lower()
        memberships = []
        for index, spec in enumerate(profile["readers"]):
            require(time.time() < expires, "timeout")
            item = {"added": [], "pending": None}
            self.lease["items"].append(item)
            groups = _reader_step(index, "identity", self._principal, spec, item, index)
            if role["name"] in groups or any(item["id"] in view for view in original):
                raise ReaderError("model", policy.SIDES[index])
            memberships.append(groups)
            app_id = item["app"]
            self._check_reader(profile, index, item, groups, owner)
            levels = _warehouse(w, self.warehouse_id, app_id, effective=True, groups=groups)
            require(levels <= {"CAN_USE"}, "warehouse")
            missing = [] if levels else ["warehouse"]
            for key, (kind, resource, privilege) in scope.items():
                if key == "model":
                    _reader_step(index, "execution", _reader_model, w, model, app_id)
                    missing.append(key)
                    continue
                have = _uc(w, kind, resource, app_id, effective=True)
                require(not (have & {"MANAGE", "ALL_PRIVILEGES"}), "isolation")
                if privilege not in have:
                    require(privilege not in _uc(w, kind, resource, app_id), "access")
                    missing.append(key)
            item["needed"] = missing
            self.persist()

        _metastore_groups(w, profile["verified_store"][0], role, memberships)
        _model_groups(w, model, role["name"], memberships)
        for index, item in enumerate(self.lease["items"]):
            app_id = item["app"]
            for key in item["needed"]:
                # Retain the original diagnosis for Studio. The leased model
                # membership supplies CAN_USE, so there is no reader ACL to own.
                if key == "warehouse":
                    continue
                require(time.time() < expires, "timeout")
                # Never confuse the on-disk intent with a receipt. A lost
                # mutation response goes to review, not blanket revocation.
                def acknowledged():
                    item["added"].append(key)
                    item["pending"] = None
                    self.persist()

                if key == "model":
                    # The group loses EXECUTE automatically when the model
                    # is killed, including while this lease is active.
                    views = _group_members(w, role)
                    require(views is not None and all(item["id"] not in view for view in views), "model")
                    _group_warehouse(w, self.warehouse_id, role["name"])
                    _reader_step(index, "execution", _reader_model, w, model, app_id)
                    require(_uc(w, "model_service", model, role["name"]) == {"EXECUTE"}, "model")
                    require(time.time() < expires, "model")
                    _reader_step(index, "membership", self._join, item, role, acknowledged)
                else:
                    kind, name, privilege = scope[key]
                    require(privilege not in _uc(w, kind, name, app_id), "access")
                    require(time.time() < expires, "timeout")
                    with self._mutation(item, key):
                        _change(w, kind, name, app_id, privilege, add=True, acknowledged=acknowledged)

        # SQL independently checks actual membership with each leased credential
        # before either reader may proceed to the data and tool checks.
        _wait_for_model(lambda: self._propagated(role, model, memberships), _PROPAGATION_SECONDS, expires)
        for item in self.lease["items"]:
            del item["model_unconfirmed"]
        self.persist()
        self.revalidate(profile)
        for index, item in enumerate(self.lease["items"]):
            self._check_lease(profile)
            _reader_step(index, "credential", self._credential, index, item)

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
        if item.get("credential_revoked") is True:
            return
        # An immediately stale list can omit a newly issued credential.
        # Delete the exact ID the issuer returned, never an inferred replacement.
        try:
            self.w.service_principal_secrets_proxy.delete(service_principal_id=item["id"], secret_id=item["credential"])
        except NotFound:
            # A missing resource before the issuer's expiry can be propagation
            # lag. Retain the journal for recovery. UC secret expiry alone is
            # informational and cannot establish revocation.
            expiry = item.get("credential_expires")
            require(type(expiry) is int and expiry <= time.time(), "cleanup")
        item["credential_revoked"] = True
        self.persist()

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
            require(key not in removals and item.get("pending") != key, "cleanup")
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
                _remove_legacy_warehouse(self.w, self.warehouse_id, app, acknowledged)
        elif key == "model":
            # Once fenced, retries only observe. A member seen after a lost
            # response might be a subsequent independent admin grant.
            if key in removals:
                require(removals[key] in ("sent", "acknowledged", "absent"), "cleanup")
                return
            role = item["model_group"]
            args = (role["id"], role["name"], item["id"])
            if _in_group(self.w, *args):
                issued()
                _membership(self.w, role["id"], item["id"], add=False)
                acknowledged()
            else:
                # Absence before first visibility can be a delayed add. Keep
                # the journal open until observed or independently reconciled.
                require(not item.get("model_unconfirmed"), "cleanup")
                removals[key] = "absent"
                self.persist()
        else:
            kind, name, privilege = _scope(self.req, self.lease["model"])[key]
            if privilege in _uc(self.w, kind, name, app):
                issued()
                _change(self.w, kind, name, app, privilege, add=False, acknowledged=acknowledged)

    def _confirm_withdrawal(self, items, credentials):
        role = items[0]["model_group"] if items else None
        require(all(item["model_group"] == role for item in items), "cleanup")
        model = _scope(self.req, self.lease["model"])["model"][1]
        # An early cancellation may race the initial propagation. Require a
        # second clean observation even if the first one shows no access.
        clean = False

        def withdrawn():
            nonlocal clean
            previous, clean = clean, False
            for item in credentials:
                if item["credential"] in {s.id for s in self.w.service_principal_secrets_proxy.list(item["id"])}:
                    return None
            views = _group_members(self.w, role) if items else ()
            if views is None or any(item["id"] in view for item in items for view in views):
                return None
            for item in items:
                # Preserve independent grants. Never revoke a model privilege
                # directly, or accept a missing assignment as proof of denial.
                effective = _uc(self.w, "model_service", model, item["app"], effective=True)
                require(effective <= {"READ_METADATA", "EXECUTE"}, "cleanup")
                if "EXECUTE" in effective:
                    return None
                require(_uc(self.w, "model_service", model, item["app"]) <= {"READ_METADATA"}, "cleanup")
            clean = True
            return True if previous else None

        _wait_for_model(withdrawn, _WITHDRAWAL_SECONDS)
        for item in credentials:
            del item["credential"]
            item.pop("credential_revoked", None)
            item.pop("credential_expires", None)
        for item in items:
            item["added"].remove("model")
            item.pop("model_unconfirmed", None)
        self.persist()

    def release(self):
        """Try every independent removal. A retry never replays a completed removal."""
        policy.live(self.w)
        incomplete = False
        withdrawing = []
        credentials = []
        for index, item in enumerate(self.lease["items"]):
            if item.get("pending"):
                incomplete = True
            if not item.get("id"):
                continue
            app = item["app"]
            require(policy.is_uuid(app) and app not in self.reserved and policy.ID.fullmatch(item["id"]), "cleanup")
            if item.get("credential"):
                try:
                    self._revoke(item)
                    credentials.append(item)
                except Exception:
                    incomplete = True
            actions = [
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
                    if key == "model":
                        # Send both removals and attempt all other cleanup
                        # before spending the shared budget on readbacks.
                        withdrawing.append(item)
                        continue
                    item["added"].remove(key)
                    self.persist()
                except Exception:
                    incomplete = True
        if withdrawing or credentials:
            try:
                self._confirm_withdrawal(withdrawing, credentials)
            except Exception:
                incomplete = True
        require(not incomplete, "cleanup")
