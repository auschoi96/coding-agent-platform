"""Exercise WorkspaceAccess through the pinned SDK serializers and a closed in-memory transport."""

import io
import json
import logging
from dataclasses import replace
from types import SimpleNamespace
from uuid import UUID

import pytest
from databricks.sdk.errors import NotFound, PermissionDenied
from databricks.sdk.service import catalog, iam, oauth2, sql

from cap_harbor import reader_controller as controller, reader_grants as grants
from cap_harbor.reader_policy import ReaderError, Request
from cap_harbor.sandbox_identity import DRIVER_SCOPES

LEFT, RIGHT, TEMP, EVAL, TRIAL, CI = (str(UUID(int=i)) for i in range(1, 7))
REQ = Request("kit", "prod", "7", "demo", 1, "a" * 64, "b" * 64)
WAREHOUSE = "a" * 16
SCIM = "/api/2.0/preview/scim/v2/ServicePrincipals"
UC = "/api/2.1/unity-catalog/"
STORE = str(UUID(int=998))
CAT, SCHEMA, MODEL = "catalog/kit", "schema/kit.cap_gateway", "model_service/kit.cap_gateway.coding_astra"
SCOPE = {CAT: "USE_CATALOG", SCHEMA: "USE_SCHEMA", MODEL: "EXECUTE"}
PRIVATE = "synthetic-never-persist"
MODEL_ROLE = {"id": "600", "name":"cap-study-model-42-prod-coding_astra"}


class Workspace:
    config = _cfg = SimpleNamespace(host="https://workspace.example.invalid", workspace_id="42", auth_type="runtime")

    def __init__(self):
        self.api_client = self
        self.warehouses = sql.WarehousesAPI(self)
        self.ai_gateway = catalog.AiGatewayAPI(self)
        self.model_owner = CI
        self.metastores = catalog.MetastoresAPI(self)
        self.store = {"metastore_id": STORE, "owner": "independent"}
        self.binding = {"workspace_id": 42, "metastore_id": STORE}
        self.model_store = STORE
        self.metastore_reads = []
        self.issued_scopes = []
        self.groups = iam.GroupsAPI(self)
        self.now = 100
        self.group_acl = [{"group_name": MODEL_ROLE["name"], "all_permissions": [{"permission_level": "CAN_USE"}]}]
        self.workspace_group = {"id": MODEL_ROLE["id"], "displayName": MODEL_ROLE["name"], "meta": {"resourceType": "Group"}}
        self.assigned_at = self.account_at = self.workspace_at = self.effective_at = 100
        self.assignment = {"principal": {"principal_id": 600, "display_name": MODEL_ROLE["name"]}, "permissions": ["USER"]}
        self.assignment_page = {"permission_assignments": [self.assignment]}
        self.assignment_at = 100
        self.service_principals = iam.ServicePrincipalsAPI(self)
        self.service_principal_secrets_proxy = oauth2.ServicePrincipalSecretsProxyAPI(self)
        self.secrets_uc = catalog.SecretsUcAPI(self)
        self.readers = [{"application_id": LEFT, "label": "First"}, {"application_id": RIGHT, "label": "Second"}]
        self.sp = {str(i): dict(id=str(i), applicationId=r["application_id"], displayName=r["label"], active=True)
                   for i, r in enumerate(self.readers, 101)}
        self.data_group = {"id": "911", "displayName": "Original Readers", "members": [{"value": "101"}]}
        self.members = {"900"}
        self.model_members = set()
        self.killed = False
        self.levels, self.inherited = {}, {}
        self.direct, self.effective = set(), set()
        self.model_acl_reads = 0
        self.credentials, self.secrets = {("101", "preexisting")}, {}
        self.events, self.journal = [], []
        self.lose_reply = None
        model = "openai/kit.cap_gateway.coding_astra"
        self.profile = dict(warehouse_id=WAREHOUSE, model=model, expires_at=1200, readers=self.readers, model_group=MODEL_ROLE,
                            workspace_id="42", verified_store=(STORE, self.store["owner"]))
        self.lease = dict(workspace="42", model=model, expires=1000, items=[])

    def access(self):
        # Recover only what the previous process actually persisted.
        if self.journal:
            self.lease = json.loads(self.journal[-1])
        return grants.WorkspaceAccess(self, REQ, self.lease, lambda: self.journal.append(json.dumps(self.lease)),
                                      excluded=(EVAL, TRIAL, CI), eval_id=EVAL, warehouse_id=WAREHOUSE)

    def do(self, method, path, *, body=None, query=None, headers=None):
        if method != "GET":
            self.events.append((method, path))
        if path == SCIM and method == "GET":
            matches = [sp for sp in self.sp.values() if query["filter"] == f'applicationId eq "{sp["applicationId"]}"']
            return {"Resources": matches if query["startIndex"] == 1 else []}
        if path == SCIM and method == "POST":
            assert {e["value"] for e in body["entitlements"]} == {"workspace-access", "databricks-sql-access"}
            self.sp["103"] = dict(body, id="103", applicationId=TEMP)
            return self.sp["103"]
        if path.startswith(SCIM + "/") and method == "GET":
            return self.sp[path.split("/")[-1]]
        if path == SCIM + "/103" and method == "PATCH":
            if self.members != {"900"}:
                pytest.fail("Temporary membership must be removed before deactivation")
            op, = body["Operations"]
            if op.get("value") is not False or op["op"] != "replace" or op["path"] != "active":
                pytest.fail("The serialized workspace SCIM patch must explicitly replace active with false")
            self.sp["103"]["active"] = False
            return {}
        if path == "/api/2.0/account/scim/v2/Groups" and method=="GET":
            return {"Resources":[{"displayName":MODEL_ROLE["name"],"id":MODEL_ROLE["id"]}]}
        if path == "/api/2.0/preview/scim/v2/Groups/600" and method == "GET":
            if self.now < self.assigned_at:
                raise NotFound(PRIVATE)
            return {"members": [{"value": m} for m in self.model_members if self.now >= self.workspace_at],
                    **self.workspace_group}
        if path == "/api/2.0/preview/permissionassignments" and method == "GET":
            return self.assignment_page if self.now >= self.assignment_at else {"permission_assignments": []}
        if path == "/api/2.0/account/scim/v2/Groups/600":
            if method == "GET":
                return dict(id="600", displayName=MODEL_ROLE["name"],
                            members=[{"value": m} for m in self.model_members if self.now >= self.account_at])
            op, = body["Operations"]
            if op["op"] == "add":
                self.model_members.add(op["value"][0]["value"])
            else:
                self.model_members.remove(op["path"].split('"')[1])
            return {}
        if path == "/api/2.0/account/scim/v2/Groups/911" and method == "GET":
            return self.data_group
        if path == "/api/2.0/account/scim/v2/Groups/500":
            if method == "GET":
                return dict(id="500", displayName="cap-study-data-42-demo-1", members=[{"value": m} for m in self.members])
            assert method == "PATCH"
            op, = body["Operations"]
            if op == {"op": "add", "path": "members", "value": [{"value": "103"}]}:
                self.members.add("103")
            else:
                assert op == {"op": "remove", "path": 'members[value eq "103"]'}
                self.members.remove("103")
            return {}
        if path == f"/api/2.0/sql/warehouses/{WAREHOUSE}" and method == "GET":
            return {"name": "cap-evals", "id": WAREHOUSE}
        if path == UC + "current-metastore-assignment" and method == "GET":
            return self.binding
        if path == UC + "metastore_summary" and method == "GET":
            return self.store
        if path == UC + "model-services/kit.cap_gateway.coding_astra" and method == "GET":
            return {"name": "model-services/kit.cap_gateway.coding_astra", "effective_owner": self.model_owner,
                    "metastore_id": self.model_store}
        if path == f"/api/2.0/permissions/warehouses/{WAREHOUSE}":
            if method == "PATCH":
                change, = body["access_control_list"]
                app = change["service_principal_name"]
                assert change == {"service_principal_name": app}
                self.levels.pop(app)
                return {}
            assert method == "GET"
            acl = [{"user_name": "operator", "all_permissions": [{"permission_level": "IS_OWNER"}]}]
            for inherited, levels in ((False, self.levels), (True, self.inherited)):
                acl.extend(dict(service_principal_name=app, all_permissions=[dict(permission_level=p, inherited=inherited)])
                           for app, p in levels.items())
            return {"access_control_list": acl + self.group_acl}
        if path.startswith("/api/2.0/accounts/servicePrincipals/"):
            sid, suffix = path.split("/")[5], path.split("/credentials/secrets")[1]
            if method == "GET":
                return {"secrets": [{"id": key} for owner, key in self.credentials if owner == sid]}
            if method == "POST":
                assert body["lifetime"] == f"{self.lease['expires'] - int(self.now) - 10}s"
                self.credentials.add((sid, "issued"))
                self.issued_scopes.append((sid, body["scopes"]))
                expected = DRIVER_SCOPES if self.profile.get("restricted_sandbox") else grants.policy.READER_SCOPES
                assert body["scopes"] == list(expected)
                return dict(id="issued", secret=PRIVATE + sid, scopes=body["scopes"], expire_time="1970-01-01T00:16:30Z")
            assert method == "DELETE" and suffix == "/issued"
            self.credentials.remove((sid, "issued"))
            return {}
        if path == UC + "secrets" and method == "POST":
            name = ".".join(body[k] for k in ("catalog_name", "schema_name", "name"))
            assert name in {REQ.secret(0), REQ.secret(1)} and name not in self.secrets
            assert body["value"] == PRIVATE + self.lease["items"][int(name[-1])]["id"]
            self.secrets[name] = body["comment"]
            return {}
        if path.startswith(UC + "secrets/"):
            name = path.split("/")[-1]
            if method == "GET":
                assert query == {"include_value": False}
                if name not in self.secrets:
                    raise NotFound("absent")
                return dict(full_name=name, comment=self.secrets[name])
            assert method == "DELETE"
            del self.secrets[name]
            self.direct.discard((EVAL, "secret/" + name, "READ_SECRET"))
            return {}
        if path.startswith((UC + "permissions/", UC + "effective-permissions/")):
            endpoint, target = path.removeprefix(UC).split("/", 1)
            if method == "GET":
                effective = endpoint == "effective-permissions"
                rows = self.direct | self.effective if effective else self.direct
                if not query:
                    assert target == MODEL and effective
                    self.model_acl_reads += 1
                    return {"privilege_assignments": [
                        {"principal": who, "privileges": [{"privilege": p}]}
                        for who, key, p in rows | {(MODEL_ROLE["name"], MODEL, "EXECUTE"), (EVAL, MODEL, "EXECUTE")}
                        if key == MODEL]}
                app = query["principal"]
                if target.startswith("metastore/"):
                    assert target == "metastore/" + STORE and app in {
                        LEFT, RIGHT, TEMP, "Original Readers", "account users", MODEL_ROLE["name"], "cap-study-data-42-demo-1"}
                    self.metastore_reads.append((app, effective))
                values = [{"privilege": p} if effective else p for who, key, p in rows if (who, key) == (app, target)]
                if not self.killed and target == MODEL:
                    if app in (MODEL_ROLE["name"], EVAL):
                        values.append("EXECUTE")
                    if effective and self.now >= self.effective_at and any(self.sp[n]["applicationId"] == app for n in self.model_members):
                        values.append({"privilege":"EXECUTE"})
                return {"privilege_assignments": [{"principal": app, "privileges": values}]}
            assert method == "PATCH" and endpoint == "permissions"
            change, = body["changes"]
            op, = set(change) - {"principal"}
            privilege, = change[op]
            app = change["principal"]
            if target.startswith("secret/"):
                assert app == EVAL and privilege == "READ_SECRET" and target[7:] in self.secrets
            else:
                assert target != MODEL and SCOPE[target] == privilege and app in {LEFT, RIGHT, TEMP}
            grant = (app, target, privilege)
            {"add": self.direct.add, "remove": self.direct.remove}[op](grant)
            if self.lose_reply == grant:
                raise TimeoutError("response lost")
            return {}
        pytest.fail("Unexpected workspace operation")


@pytest.fixture
def w(monkeypatch, capsys, caplog):
    monkeypatch.setenv("DATABRICKS_RUNTIME_VERSION", "synthetic")
    caplog.set_level(logging.DEBUG)
    workspace = Workspace()
    monkeypatch.setattr(grants, "time", SimpleNamespace(time=lambda: workspace.now, monotonic=lambda: workspace.now,
                        sleep=lambda seconds: setattr(workspace, "now", workspace.now + seconds)))
    yield workspace
    assert PRIVATE not in "".join(workspace.journal) + caplog.text
    assert capsys.readouterr() == ("", "")
    assert all(workspace.sp[sid]["active"] for sid in ("101", "102"))
    assert ("101", "preexisting") in workspace.credentials


@pytest.fixture
def restricted(w):
    w.store["owner"] = "account users"
    w.profile.update(restricted_sandbox=True, protected=["private.sales.reference"],
                     grading={"table_id": str(UUID(int=997))}, verified_store=(STORE, "account users"))
    w.lease.update(restricted_sandbox=True, protected_grading=True)
    return w


def test_metastore_checks_include_the_universal_row_even_on_a_principal_filter():
    direct = {"principal": "account users", "principal_id": "9", "privileges": ["USE_MARKETPLACE_ASSETS"]}
    effective = {"principal": "account users", "privileges": [{"privilege": "USE_MARKETPLACE_ASSETS"}]}
    def get(method, path, *, query):
        assert method == "GET" and query["principal"] in (LEFT, RIGHT, "account users", MODEL_ROLE["name"])
        if path == UC + "permissions/metastore/" + STORE:
            return {"privilege_assignments": [direct]}
        assert path == UC + "effective-permissions/metastore/" + STORE
        return {"privilege_assignments": [effective]}
    workspace = SimpleNamespace(api_client=SimpleNamespace(do=get))
    for principal in (LEFT, RIGHT, "account users", MODEL_ROLE["name"]):
        grants._metastore_grants(workspace, STORE, principal)
    effective["privileges"].append({"privilege": "MANAGE"})
    with pytest.raises(ReaderError, match="isolation"):
        grants._metastore_grants(workspace, STORE, RIGHT)
    effective["privileges"].pop()
    effective["principal"] = "Original Readers"
    grants._metastore_grants(workspace, STORE, LEFT, {"Original Readers"})
    with pytest.raises(ReaderError, match="isolation"):
        grants._metastore_grants(workspace, STORE, LEFT)
    effective["privileges"].append({"privilege": "MANAGE"})
    with pytest.raises(ReaderError, match="isolation"):
        grants._metastore_grants(workspace, STORE, LEFT, {"Original Readers"})
    effective["privileges"].pop()
    effective["principal"] = "account users"
    direct["principal"] = "Original Readers"
    with pytest.raises(ReaderError, match="isolation"):
        grants._metastore_grants(workspace, STORE, LEFT, {"Original Readers"})
    direct["principal"] = "account users"
    direct["privileges"].append("CREATE_CATALOG")
    with pytest.raises(ReaderError, match="isolation"):
        grants._metastore_grants(workspace, STORE, LEFT)
    direct.update(principal="other", privileges=["USE_MARKETPLACE_ASSETS"])
    with pytest.raises(ReaderError, match="isolation"):
        grants._metastore_grants(workspace, STORE, LEFT)


@pytest.mark.parametrize("controlled", [False, True], ids=["v4", "v5"])
def test_restricted_issues_only_driver_scopes_to_the_pair_and_cleanup_needs_no_metastore(restricted, controlled):
    w = restricted
    if controlled:
        w.profile["controlled_query"] = w.lease["controlled_query"] = True
    w.sp["101"]["groups"] = [{"display": "users"}]
    w.effective.add(("account users", "metastore/" + STORE, "USE_MARKETPLACE_ASSETS"))
    w.access().provision(w.profile)
    assert set(DRIVER_SCOPES) == {"sandbox", "sql:restricted-query", "ai-gateway"}
    assert w.issued_scopes == [(sid, list(DRIVER_SCOPES)) for sid in ("101", "102")]
    principals = (LEFT, RIGHT, "account users", MODEL_ROLE["name"])
    assert w.metastore_reads == [(app, effective) for app in principals for effective in (True, False)] * 2
    assert len(w.secrets) == 2
    w.metastores = None
    w.access().release()
    writes = w.events.copy()
    w.access().release()
    assert w.events == writes and not w.direct and not w.model_members and not w.secrets
    assert w.credentials == {("101", "preexisting")}


@pytest.mark.parametrize("change", [
    lambda w: w.lease.update(controlled_query=True),
    lambda w: w.profile.update(controlled_query=True),
    lambda w: w.lease.update(controlled_query=False),
    lambda w: w.lease.pop("restricted_sandbox"),
    lambda w: w.profile.pop("restricted_sandbox"),
    lambda w: w.profile.update(restricted_sandbox=1),
    lambda w: w.lease.update(restricted_sandbox=1),
    lambda w: w.lease.update(synthetic=True),
    lambda w: w.profile.update(allow_synthetic_names=False),
    lambda w: w.lease.pop("protected_grading"),
    lambda w: w.profile.pop("grading"),
    lambda w: w.profile.pop("verified_store"),
    lambda w: w.profile.update(workspace_id="43"),
    lambda w: w.readers.pop(),
    lambda w: w.readers.__setitem__(1, {"label": "Temporary", "temporary_group_id": "500"}),
    lambda w: setattr(w, "model_store", LEFT),
    lambda w: w.profile.update(verified_store=(STORE, RIGHT)),
    lambda w: w.profile.update(verified_store=(STORE, MODEL_ROLE["name"])),
    lambda w: w.effective.add((RIGHT, "metastore/" + STORE, "MANAGE")),
    lambda w: w.direct.add((LEFT, "metastore/" + STORE, "CREATE_CATALOG")),
])
def test_v4_mismatches_block_both_readers_before_mutations(restricted, change):
    w = restricted
    change(w)
    with pytest.raises(ReaderError):
        w.access().provision(w.profile)
    assert not w.events and not w.issued_scopes


@pytest.mark.parametrize("owner,issue", [("Account Users", "metastore"), (LEFT, "isolation"), (MODEL_ROLE["name"], "isolation")])
def test_only_broad_unrestricted_ownership_reports_metastore(w, owner, issue):
    w.store["owner"] = owner
    w.profile["verified_store"] = (STORE, owner)
    with pytest.raises(ReaderError, match=issue):
        w.access().provision(w.profile)
    assert not w.events


@pytest.mark.parametrize("principal", ["Original Readers", "account users", MODEL_ROLE["name"]])
def test_group_metastore_rights_block_before_grants_even_with_empty_reader_filters(restricted, principal):
    w = restricted
    w.sp["101"]["groups"] = [{"display": "Original Readers", "value": "911"}]
    w.direct.add((principal, "metastore/" + STORE, "CREATE_CATALOG"))
    with pytest.raises(ReaderError, match="isolation"):
        w.access().provision(w.profile)
    assert (principal, False) in w.metastore_reads and not w.events


@pytest.mark.parametrize("change", [{"groups": [{"value": "99"}]}, {"members": []}])
def test_unverified_or_nested_group_cannot_supply_a_reader_membership(w, change):
    w.sp["101"]["groups"] = [{"display": "Original Readers", "value": "911"}]
    w.data_group.update(change)
    with pytest.raises(ReaderError, match="isolation|identity"):
        w.access().provision(w.profile)
    assert not w.events


@pytest.mark.parametrize("returned", [[], [*DRIVER_SCOPES, "unity-catalog:read"], [*DRIVER_SCOPES, "sandbox"],
                                      list(grants.policy.READER_SCOPES)])
def test_rejected_v4_scope_receipt_revokes_both_issued_ids(restricted, monkeypatch, returned):
    w = restricted
    create = w.service_principal_secrets_proxy.create

    def mismatched(**kwargs):
        issued = create(**kwargs)
        if kwargs["service_principal_id"] == "102":
            issued.scopes = returned
        return issued

    monkeypatch.setattr(w.service_principal_secrets_proxy, "create", mismatched)
    with pytest.raises(ReaderError, match="credential") as error:
        w.access().provision(w.profile)
    assert error.value.side == "modeled-data" and set(w.secrets) == {REQ.secret(0)}
    assert [i["credential"] for i in json.loads(w.journal[-1])["items"]] == ["issued", "issued"]
    w.access().release()
    assert w.credentials == {("101", "preexisting")} and not w.secrets and not w.model_members and not w.direct


@pytest.mark.parametrize("change,issue", [
    (lambda w: w.binding.update(workspace_id=43), "isolation"),
    (lambda w: w.binding.update(metastore_id=LEFT), "isolation"),
    (lambda w: (w.binding.update(metastore_id=LEFT), w.store.update(metastore_id=LEFT)), "isolation"),
    (lambda w: w.store.update(owner="owner@example.invalid"), "isolation"),
    (lambda w: w.store.update(owner=None), "isolation"),
    (lambda w: setattr(w, "metastores", None), "access"),
    (lambda w: setattr(w, "model_store", LEFT), "model"),
    (lambda w: w.effective.add((RIGHT, "metastore/" + STORE, "MANAGE")), "isolation"),
    (lambda w: w.effective.add(("account users", "metastore/" + STORE, "MANAGE")), "isolation"),
    (lambda w: w.effective.add(("Original Readers", "metastore/" + STORE, "MANAGE")), "isolation"),
    (lambda w: w.effective.add((MODEL_ROLE["name"], "metastore/" + STORE, "MANAGE")), "isolation"),
    (lambda w: w.direct.add((LEFT, "metastore/" + STORE, "CREATE_CATALOG")), "isolation"),
    (lambda w: w.sp["102"].update(applicationId=LEFT), "identity"),
])
def test_drift_after_issuance_withdraws_the_pair_and_grader_without_activation(restricted, monkeypatch, change, issue):
    from test_reader_access import Files

    w = restricted
    w.sp["101"]["groups"] = [{"display": "Original Readers", "value": "911"}]
    req = replace(REQ, preflight=True)
    profile = dict(w.profile, minutes=15)
    del profile["model_group"], profile["verified_store"]
    pending = f"{req.root}/pending/{req.run}.json"
    grader = []

    class Journal(Files):
        def upload(self, path, stream, *, overwrite):
            assert path != req.activation
            super().upload(path, stream, overwrite=overwrite)
            if path == pending:
                w.lease = json.loads(self[path])

    def acquire(*args):
        assert len(w.secrets) == 2
        grader.append("acquire")
        change(w)

    w.files = Journal()
    w.tables = SimpleNamespace(exists=lambda full_name: SimpleNamespace(table_exists=True))
    args = SimpleNamespace(catalog="kit", env="prod", ci_id=CI, trial_id=TRIAL, eval_id=EVAL, warehouse=WAREHOUSE,
                           kit_folder="/Workspace/Users/controller/kit")
    monkeypatch.setattr(controller, "time", grants.time)
    monkeypatch.setattr(controller, "_authorize", lambda *_: (req, profile.copy()))
    monkeypatch.setattr(controller, "_terminal", lambda *_: False)
    monkeypatch.setattr(controller, "model_group", lambda *_: MODEL_ROLE)
    monkeypatch.setattr(controller.grader_access, "acquire", acquire)
    monkeypatch.setattr(controller.grader_access, "release", lambda *_: grader.append("release"))
    active = set()
    with pytest.raises(ReaderError, match=issue):
        controller.Controller(w, args).start(req.run, active)
    assert grader == ["acquire", "release"] and not active and pending not in w.files
    assert not w.secrets and not w.model_members and w.credentials == {("101", "preexisting")}
    assert w.direct <= {(LEFT, "metastore/" + STORE, "CREATE_CATALOG")}
    status = json.loads(w.files[req.status])
    assert status == dict(req.status_record("blocked", issue=issue, restricted=True),
                          **({"side": "modeled-data"} if issue == "identity" else {}))


def test_existing_and_incremental_access_survive_restart_and_replay(w):
    w.levels[LEFT] = "CAN_USE"
    w.direct.update((LEFT, target, p) for target, p in SCOPE.items() if target != MODEL)
    w.direct.add((RIGHT, CAT, "USE_CATALOG"))
    w.effective.add((RIGHT, SCHEMA, "USE_SCHEMA"))
    before = w.direct.copy()
    w.access().provision(w.profile)
    assert [i["needed"] for i in w.lease["items"]] == [["model"], ["warehouse", "model"]]
    assert [i["added"] for i in w.lease["items"]] == [["model"], ["model"]]
    assert w.levels == {LEFT: "CAN_USE"}
    assert w.model_members == {"101","102"}
    assert w.direct == before | {
        (EVAL, "secret/" + REQ.secret(i), "READ_SECRET") for i in (0, 1)}
    writes = w.events.copy()
    with pytest.raises(ReaderError):
        w.access().provision(w.profile)
    assert w.events == writes
    w.access().release()
    assert w.levels == {LEFT: "CAN_USE"} and w.direct == before
    assert not w.model_members
    assert not w.secrets and w.credentials == {("101", "preexisting")}
    writes = w.events.copy()
    w.access().release()
    assert w.events == writes


def test_temporary_principal_loses_membership_then_is_deactivated(w):
    w.readers[1] = {"label": "Temporary", "temporary_group_id": "500"}
    w.access().provision(w.profile)
    assert w.members == {"900", "103"} and w.sp["103"]["active"]
    w.access().release()
    assert w.members == {"900"} and w.sp["103"]["active"] is False
    assert w.lease["items"][1]["deactivated"] is True
    assert not w.levels and not w.direct and not w.secrets


def test_an_empty_credential_list_does_not_skip_revocation(w, monkeypatch):
    w.access().provision(w.profile)
    sightings = []

    def empty(sid):
        sightings.append((sid, w.now))
        return []

    monkeypatch.setattr(w.service_principal_secrets_proxy, "list", empty)
    w.access().release()
    assert {c for c in w.credentials} == {("101", "preexisting")}
    for sid in ("101", "102"):
        assert len({timestamp for owner, timestamp in sightings if owner == sid}) >= 2


def test_stale_revocation_keeps_journal_and_retry_never_deletes_another_credential(w, monkeypatch):
    w.access().provision(w.profile)
    with monkeypatch.context() as local:
        local.setattr(w.service_principal_secrets_proxy, "list", lambda _: [SimpleNamespace(id="issued")])
        with pytest.raises(ReaderError, match="cleanup"):
            w.access().release()
    assert not w.secrets and not w.model_members
    assert all(item["credential"] == "issued" and item["credential_revoked"]
               for item in json.loads(w.journal[-1])["items"])
    writes = w.events.copy()
    w.access().release()
    assert writes == w.events and all("credential" not in i for i in w.lease["items"])


def test_missing_delete_before_expiry_is_not_a_withdrawal_receipt(w, monkeypatch):
    w.access().provision(w.profile)
    with monkeypatch.context() as local:
        def missing(**kwargs):
            raise NotFound("delayed visibility")

        local.setattr(w.service_principal_secrets_proxy, "delete", missing)
        local.setattr(w.service_principal_secrets_proxy, "list", lambda _: [])
        with pytest.raises(ReaderError, match="cleanup"):
            w.access().release()
    assert all(item["credential"] == "issued" for item in json.loads(w.journal[-1])["items"])
    w.access().release()
    assert w.credentials == {("101", "preexisting")}


def test_persisting_the_credential_intent_can_consume_the_remaining_time(w):
    access = w.access()
    save = access.persist

    def delayed():
        save()
        if any(i.get("pending") == "credential" for i in w.lease["items"]):
            w.now = w.lease["expires"]

    access.persist = delayed
    with pytest.raises(ReaderError, match="timeout"):
        access.provision(w.profile)
    assert not any("/credentials/" in path for _, path in w.events)
    w.access().release()
    assert not w.direct and not w.model_members


def test_retry_cannot_disable_a_renamed_principal_or_repeat_completed_removals(w):
    w.readers[1] = {"label": "Temporary", "temporary_group_id": "500"}
    w.access().provision(w.profile)
    sp = w.sp["103"]
    original, sp["displayName"] = sp["displayName"], "changed"
    with pytest.raises(ReaderError, match="cleanup"):
        w.access().release()
    assert sp["active"] and w.members == {"900"} and not w.direct and not w.levels
    writes = w.events.copy()
    sp.update(displayName=original, active=False)  # operator reconciled the outstanding item
    w.access().release()
    assert w.events == writes and w.lease["items"][1]["deactivated"]


def test_drift_preserves_replacement_acl_and_secret_while_other_undo_continues(w):
    w.access().provision(w.profile)
    w.levels[LEFT] = "CAN_MANAGE"
    w.secrets[REQ.secret(0)] = "replaced"
    with pytest.raises(ReaderError, match="cleanup"):
        w.access().release()
    assert w.levels == {LEFT: "CAN_MANAGE"} and w.secrets == {REQ.secret(0): "replaced"}
    assert w.credentials == {("101", "preexisting")}
    assert w.direct == {(EVAL, "secret/" + REQ.secret(0), "READ_SECRET")}
    assert [i["added"] for i in w.lease["items"]] == [[], []]


def test_lost_grant_reply_does_not_authorize_removal_or_reissue(w):
    w.lose_reply = (RIGHT, SCHEMA, "USE_SCHEMA")
    with pytest.raises(TimeoutError):
        w.access().provision(w.profile)
    assert json.loads(w.journal[-1])["items"][1]["pending"] == "schema"
    with pytest.raises(ReaderError, match="cleanup"):
        w.access().release()
    assert w.direct == {w.lose_reply} and not w.levels and not w.secrets
    assert w.credentials == {("101", "preexisting")}
    writes = w.events.copy()
    with pytest.raises(ReaderError, match="cleanup"):
        w.access().release()
    assert w.events == writes


@pytest.mark.parametrize("hazard", ["duplicate", "reserved", "app", "admin", "manage"])
def test_rejects_unsafe_second_principal_before_grants_or_credentials(w, hazard):
    if hazard in {"duplicate", "reserved"}:
        w.readers[1]["application_id"] = LEFT if hazard == "duplicate" else EVAL
    elif hazard == "app":
        w.sp["102"]["displayName"] = w.readers[1]["label"] = "App-test"
    elif hazard == "admin":
        w.sp["102"]["groups"] = [{"display": "Admins"}]
    else:
        w.effective.add((RIGHT, CAT, "MANAGE"))
    with pytest.raises(ReaderError, match="isolation|reader"):
        w.access().provision(w.profile)
    w.access().release()
    assert not w.events


def test_inherited_warehouse_management_is_not_a_missing_can_use_grant(w):
    w.inherited[RIGHT] = "CAN_MANAGE"
    with pytest.raises(ReaderError, match="warehouse|isolation"):
        w.access().provision(w.profile)
    assert not w.events


def test_inherited_can_use_needs_no_direct_warehouse_grant(w):
    w.inherited[LEFT] = "CAN_USE"
    w.access().provision(w.profile)
    redundant = LEFT in w.levels
    w.access().release()
    assert w.inherited == {LEFT: "CAN_USE"} and not w.levels
    assert not redundant, "Reader already inherited CAN_USE"


@pytest.mark.parametrize("change", [
    lambda w: w.group_acl.clear(),
    lambda w: w.group_acl.append(w.group_acl[0]),
    lambda w: w.group_acl[0].update(group_name="different"),
    lambda w: w.group_acl[0].update(service_principal_name=LEFT),
    lambda w: w.group_acl[0]["all_permissions"][0].update(inherited=True),
    lambda w: w.group_acl[0]["all_permissions"][0].update(inherited_from_object=["parent"]),
    lambda w: w.group_acl[0]["all_permissions"][0].update(permission_level="CAN_MANAGE"),
    lambda w: w.group_acl[0]["all_permissions"].append({"permission_level": "CAN_MONITOR"}),
])
def test_direct_group_use_required_even_if_both_readers_already_have_access(w, change):
    w.levels.update({LEFT: "CAN_USE", RIGHT: "CAN_USE"})
    change(w)
    with pytest.raises(ReaderError, match="warehouse"):
        w.access().provision(w.profile)
    assert not w.events and not w.lease["items"]


@pytest.mark.parametrize("change", [
    lambda w: w.assignment.update(permissions=["ADMIN"]),
    lambda w: w.assignment.update(error=PRIVATE),
    lambda w: w.assignment["principal"].update(principal_id=601),
    lambda w: w.assignment["principal"].update(display_name="wrong"),
    lambda w: w.assignment_page["permission_assignments"].append(w.assignment),
    lambda w: w.assignment_page.update(next_page_token="more"),
    lambda w: w.workspace_group.update(meta={"resourceType": "WorkspaceGroup"}),
    lambda w: w.workspace_group.update(id="601"),
    lambda w: w.workspace_group.update(displayName="different"),
    lambda w: w.workspace_group.update(roles=[{"value": "admin"}]),
    lambda w: w.workspace_group.update(groups=[{"value": "1"}]),
    lambda w: w.workspace_group.update(members=[{"value": "102"}]),
    lambda w: w.model_members.add("101"),
    lambda w: w.direct.add((MODEL_ROLE["name"], MODEL, "MANAGE")),
])
def test_wrong_group_or_assignment_fails_before_writes(w, change):
    change(w)
    with pytest.raises(ReaderError, match="model"):
        w.access().provision(w.profile)
    assert not w.events and w.now == 100


def test_waits_for_workspace_assignment_then_both_readers_before_issuance(w, monkeypatch):
    w.assignment_at, w.assigned_at = 103, 106
    w.account_at, w.workspace_at, w.effective_at = 112, 121, 148
    original = grants.WorkspaceAccess._credential

    def checked(access, index, item):
        assert w.now == 121 and w.model_members == {"101", "102"}
        original(access, index, item)

    monkeypatch.setattr(grants.WorkspaceAccess, "_credential", checked)
    w.access().provision(w.profile)
    w.access().release()
    assert not w.model_members and not w.direct
    assert not any("warehouses" in path for _, path in w.events)
    assert sum(method == "PATCH" and path.endswith("/Groups/600") for method, path in w.events) == 4


@pytest.mark.parametrize("late", ["assignment_at", "assigned_at", "account_at", "workspace_at"])
def test_propagation_fails_closed_at_lease_expiry(w, late):
    w.lease["expires"] = 117
    setattr(w, late, 118)
    with pytest.raises(ReaderError, match="model" if late in {"assignment_at", "assigned_at"} else "membership"):
        w.access().provision(w.profile)
    assert w.now == 117 and not any("/credentials/" in path for _, path in w.events)
    if late in {"assignment_at", "assigned_at"}:
        assert not w.events
    if late == "account_at":
        with pytest.raises(ReaderError, match="cleanup"):
            w.access().release()
        assert w.model_members == {"101", "102"}
        w.now = 118
    w.access().release()
    assert not w.direct and not w.model_members


def test_no_independent_wait_per_reader_or_late_success(w):
    w.workspace_at = w.now + grants._PROPAGATION_SECONDS
    with pytest.raises(ReaderError, match="membership"):
        w.access().provision(w.profile)
    assert w.now == w.workspace_at and not w.secrets
    w.access().release()
    assert not w.model_members


@pytest.mark.parametrize("empty", [{LEFT}, {RIGHT}, {LEFT, RIGHT}])
def test_filtered_effective_can_omit_group_execute_after_both_scim_views_agree(w, monkeypatch, empty):
    original = w.do
    checked = []

    def omitted(method, path, **kwargs):
        reply = original(method, path, **kwargs)
        if path.endswith("effective-permissions/" + MODEL) and kwargs["query"].get("principal") in empty:
            if w.model_members == {"101", "102"}:
                checked.append(kwargs["query"]["principal"])
            return {}
        return reply

    monkeypatch.setattr(w, "do", omitted)
    w.access().provision(w.profile)
    assert set(checked) == empty and w.now == 100 and len(w.secrets) == 2
    assert w.model_acl_reads == 2
    w.access().release()
    assert not w.model_members and not w.secrets and not w.direct


def test_missing_workspace_membership_identifies_only_the_missing_side(w):
    w.workspace_group["members"] = []
    original = w.do

    def partial(method, path, **kwargs):
        reply = original(method, path, **kwargs)
        if path.endswith("/preview/scim/v2/Groups/600") and "101" in w.model_members:
            reply["members"] = [{"value": "101"}]
        return reply

    w.do = partial
    with pytest.raises(ReaderError, match="membership") as exc:
        w.access().provision(w.profile)
    assert exc.value.side == "modeled-data" and not w.secrets
    w.access().release()
    assert not w.model_members


@pytest.mark.parametrize("principal,side", [("Original Readers", "current"), ("account users", None)])
@pytest.mark.parametrize("privilege", ["EXECUTE", "ALL_PRIVILEGES", "MANAGE"])
def test_other_group_rights_not_expanded_by_the_reader_filter_block_access(w, principal, side, privilege):
    w.sp["101"]["groups"] = [{"display": "Original Readers", "value": "911"}]
    w.effective.add((principal, MODEL, privilege))
    with pytest.raises(ReaderError, match="execution") as exc:
        w.access().provision(w.profile)
    assert exc.value.side == side and not w.events


@pytest.mark.parametrize("owner", [RIGHT, "Original Readers", MODEL_ROLE["name"]])
def test_model_ownership_drift_since_registration_blocks_grants(w, owner):
    w.sp["101"]["groups"] = [{"display": "Original Readers", "value": "911"}]
    w.model_owner = owner
    with pytest.raises(ReaderError, match="execution|model"):
        w.access().provision(w.profile)
    assert not w.events


@pytest.mark.parametrize("fault", ["missing", "partial", "inherited", "duplicate"])
def test_incomplete_or_ambiguous_model_acl_blocks_before_grants(w, monkeypatch, fault):
    original = w.do

    def malformed(method, path, **kwargs):
        reply = original(method, path, **kwargs)
        if path.endswith("/" + MODEL) and not kwargs["query"]:
            if fault == "missing":
                return {}
            if fault == "partial":
                reply["next_page_token"] = "more"
            if fault == "inherited":
                for row in reply["privilege_assignments"]:
                    row["privileges"][0].update(inherited_from_type="SCHEMA")
        if fault == "duplicate" and path.endswith("/" + MODEL) and kwargs["query"].get("principal") == MODEL_ROLE["name"]:
            reply["privilege_assignments"] *= 2
        return reply

    monkeypatch.setattr(w, "do", malformed)
    with pytest.raises(ReaderError):
        w.access().provision(w.profile)
    assert not w.events


@pytest.mark.parametrize("change", ["different_group", "parent", "direct", "elevated"])
def test_no_alternate_source_after_membership_even_if_reader_filter_is_empty(w, monkeypatch, change):
    original = w.do

    def drift(method, path, **kwargs):
        reply = original(method, path, **kwargs)
        if w.model_members == {"101", "102"} and path.endswith("/" + MODEL) and kwargs["query"].get("principal") == RIGHT:
            row, = reply["privilege_assignments"]
            if "effective-permissions" in path:
                if change == "different_group":
                    row["principal"] = "Other Readers"
                elif change == "parent":
                    row["privileges"][0].update(inherited_from_type="SCHEMA", inherited_from_name="kit.cap_gateway")
                else:
                    return {}
            elif change in ("direct", "elevated"):
                row["privileges"] = ["EXECUTE" if change == "direct" else "MANAGE"]
        return reply

    monkeypatch.setattr(w, "do", drift)
    with pytest.raises(ReaderError, match="execution") as exc:
        w.access().provision(w.profile)
    assert exc.value.side == "modeled-data" and not w.secrets
    w.access().release()
    assert not w.model_members and not w.direct


@pytest.mark.parametrize("change,issue", [
    (lambda w: setattr(w, "killed", True), "model"),
    (lambda w: w.group_acl.clear(), "warehouse"),
    (lambda w: w.assignment.update(permissions=["ADMIN"]), "model"),
    (lambda w: w.sp["102"].update(groups=[{"display": "Other Readers"}]), "identity"),
    (lambda w: w.sp["101"].update(applicationId=RIGHT), "identity"),
    (lambda w: w.direct.add((RIGHT, MODEL, "EXECUTE")), "execution"),
    (lambda w: w.direct.add((MODEL_ROLE["name"], "metastore/" + STORE, "MANAGE")), "isolation"),
    (lambda w: w.effective.add((RIGHT, MODEL, "MANAGE")), "execution"),
])
def test_drift_during_propagation_never_issues_either_credential(w, monkeypatch, change, issue):
    w.workspace_at = 103

    def drift(seconds):
        w.now += seconds
        change(w)

    monkeypatch.setattr(grants.time, "sleep", drift)
    with pytest.raises(ReaderError, match=issue):
        w.access().provision(w.profile)
    assert not any("/credentials/" in path for _, path in w.events)
    if w.assignment["permissions"] != ["USER"] or w.effective or (RIGHT, MODEL, "EXECUTE") in w.direct:
        with pytest.raises(ReaderError, match="cleanup"):
            w.access().release()
        assert all(item["added"] == ["model"] for item in w.lease["items"])
    else:
        w.access().release()
    assert not w.model_members


@pytest.mark.parametrize("lag", ["account", "workspace", "effective"])
def test_withdrawal_waits_for_both_readers_after_expiry(w, monkeypatch, lag):
    w.direct.add((LEFT, MODEL, "READ_METADATA"))
    w.access().provision(w.profile)
    w.now = w.lease["expires"] + 10
    start = w.now
    original = w.do

    def delayed(method, path, **kwargs):
        reply = original(method, path, **kwargs)
        if method == "GET" and not w.model_members and w.now < start + 18:
            if lag == "account" and path == grants._GROUPS + "600":
                reply["members"] = [{"value": "101"}]
            if lag == "workspace" and path.endswith("/preview/scim/v2/Groups/600"):
                reply["members"] = [{"value": "102"}]
            if lag == "effective" and path.endswith("effective-permissions/" + MODEL) and kwargs["query"]["principal"] == RIGHT:
                reply["privilege_assignments"][0]["privileges"].append({"privilege": "EXECUTE"})
        return reply

    monkeypatch.setattr(w, "do", delayed)
    w.access().release()
    assert start + 18 <= w.now < start + grants._PROPAGATION_SECONDS
    assert not w.model_members and w.direct == {(LEFT, MODEL, "READ_METADATA")}
    assert all(not item["added"] for item in w.lease["items"])
    assert sum(path == grants._GROUPS + "600" for _, path in w.events) == 4


def test_slow_effective_grant_cache_is_observed_without_another_removal(w, monkeypatch):
    w.access().provision(w.profile)
    start = w.now
    original = w.do
    reads = []

    def delayed(method, path, **kwargs):
        reply = original(method, path, **kwargs)
        if (method == "GET" and not w.model_members and path.endswith("effective-permissions/" + MODEL)
                and kwargs["query"]["principal"] == LEFT):
            reads.append(w.now)
            if w.now - start < 300:
                reply["privilege_assignments"][0]["privileges"].append({"privilege":"EXECUTE"})
        return reply

    monkeypatch.setattr(w,"do",delayed)
    w.access().release()
    assert 300 <= w.now - start < grants._WITHDRAWAL_SECONDS
    assert len(reads) < 25 and reads[-2] >= start + 300
    assert sum(path == grants._GROUPS + "600" for _,path in w.events) == 4
    assert all(not item["added"] and "credential" not in item for item in w.lease["items"])


@pytest.mark.parametrize("lag", ["workspace", "effective", "unassigned"])
def test_withdrawal_timeout_keeps_journal_and_retry_is_read_only(w, lag):
    w.access().provision(w.profile)
    if lag == "workspace":
        w.workspace_group["members"] = [{"value": "102"}]
    elif lag == "effective":
        w.effective.add((RIGHT, MODEL, "EXECUTE"))
    else:
        w.assignment_at = 9999
    start = w.now
    with pytest.raises(ReaderError, match="cleanup"):
        w.access().release()
    assert w.now - start == grants._WITHDRAWAL_SECONDS
    assert not w.model_members and not w.direct and not w.secrets
    assert all(i["added"] == ["model"] and i["removals"]["model"] == "acknowledged"
               for i in json.loads(w.journal[-1])["items"])
    writes = w.events.copy()
    w.workspace_group.pop("members", None)
    w.effective.clear()
    w.assignment_at = w.now
    w.access().release()
    assert w.events == writes and all(not i["added"] for i in w.lease["items"])


@pytest.mark.parametrize("loss", ["response", "readback", "already_absent"])
def test_uncertain_removal_never_revokes_a_later_admin_membership(w, monkeypatch, loss):
    w.access().provision(w.profile)
    if loss == "already_absent":
        w.model_members.remove("101")
    original = w.do
    failed = False

    def lost(method, path, **kwargs):
        nonlocal failed
        reply = original(method, path, **kwargs)
        if not failed and ((loss == "response" and method == "PATCH" and path == grants._GROUPS + "600")
                           or (loss != "response" and path.endswith("/preview/scim/v2/Groups/600"))):
            failed = True
            raise TimeoutError(PRIVATE)
        return reply

    monkeypatch.setattr(w, "do", lost)
    with pytest.raises(ReaderError, match="cleanup"):
        w.access().release()
    assert failed and not w.model_members
    first = json.loads(w.journal[-1])["items"][0]
    assert first["added"] == ["model"]
    assert first["removals"]["model"] == {"response": "sent", "readback": "acknowledged", "already_absent": "absent"}[loss]
    writes = w.events.copy()
    w.model_members.add("101")
    with pytest.raises(ReaderError, match="cleanup"):
        w.access().release()
    assert w.model_members == {"101"} and w.events == writes
    w.model_members.clear()
    w.access().release()
    assert w.events == writes


@pytest.mark.parametrize("fault", ["account", "workspace", "uc", "late"])
def test_incomplete_or_late_proof_cannot_clear_the_journal(w, monkeypatch, fault):
    w.access().provision(w.profile)
    original = w.do

    def ambiguous(method, path, **kwargs):
        reply = original(method, path, **kwargs)
        if method == "GET" and not w.model_members:
            if fault == "account" and path == grants._GROUPS + "600":
                reply["has_more"] = True
            if fault == "workspace" and path.endswith("/preview/scim/v2/Groups/600"):
                reply["members"] = [{"value": None}]
            if path.endswith("effective-permissions/" + MODEL):
                if fault == "uc":
                    reply["next_page_token"] = "more"
                elif fault == "late":
                    w.now += grants._WITHDRAWAL_SECONDS
        return reply

    monkeypatch.setattr(w, "do", ambiguous)
    with pytest.raises(ReaderError, match="cleanup"):
        w.access().release()
    assert all(i["added"] == ["model"] for i in json.loads(w.journal[-1])["items"])
    writes = w.events.copy()
    monkeypatch.setattr(w, "do", original)
    w.access().release()
    assert w.events == writes


def test_cancelled_before_propagation_does_not_trust_first_empty_read(w, monkeypatch):
    w.workspace_at = w.effective_at = 9999
    w.lease["expires"] = 105
    with pytest.raises(ReaderError, match="membership"):
        w.access().provision(w.profile)
    assert all(i["model_unconfirmed"] for i in w.lease["items"])
    original = grants.time.sleep

    def delayed_visibility(seconds):
        original(seconds)
        if w.now == 108:
            w.effective.add((LEFT, MODEL, "EXECUTE"))
        if w.now >= 117:
            w.effective.clear()

    monkeypatch.setattr(grants.time, "sleep", delayed_visibility)
    w.access().release()
    assert w.now >= 117 and not w.model_members
    assert all("model_unconfirmed" not in i and not i["added"] for i in w.lease["items"])


@pytest.mark.parametrize("state", ["sent", "acknowledged", "pending", "drift"])
def test_legacy_ambiguous_or_changed_warehouse_access_is_never_replayed(w, state):
    item = {"app": LEFT, "id": "101", "added": ["warehouse"]}
    if state == "pending":
        item.update(pending="warehouse", added=[])
    elif state != "drift":
        item["removals"] = {"warehouse": state}
    w.lease["items"] = [item]
    w.levels[LEFT] = "CAN_MANAGE" if state == "drift" else "CAN_USE"
    for _ in range(2):
        with pytest.raises(ReaderError, match="cleanup"):
            w.access().release()
    assert not w.events and LEFT in w.levels


def test_legacy_owned_warehouse_removal_survives_restart(w):
    w.lease["items"] = [{"app": LEFT, "id": "101", "added": ["warehouse"]}]
    w.levels.update({LEFT: "CAN_USE", RIGHT: "CAN_USE"})
    w.access().release()
    w.access().release()
    assert w.events == [("PATCH", "/api/2.0/permissions/warehouses/" + WAREHOUSE)]
    assert w.levels == {RIGHT: "CAN_USE"} and w.group_acl


@pytest.mark.parametrize("reader,side", [("101", "current"), ("102", "modeled-data")])
def test_rejected_credential_can_be_rolled_back_without_stranding_membership(w, monkeypatch, reader, side):
    original = w.service_principal_secrets_proxy.create

    def denied(**kwargs):
        if kwargs["service_principal_id"] == reader:
            raise PermissionDenied(PRIVATE)
        return original(**kwargs)

    monkeypatch.setattr(w.service_principal_secrets_proxy, "create", denied)
    with pytest.raises(ReaderError, match="credential") as exc:
        w.access().provision(w.profile)
    assert exc.value.side == side and exc.value.__context__ is None
    w.access().release()
    assert not w.direct and not w.levels and not w.secrets and not w.model_members
    assert w.credentials == {("101", "preexisting")} and not any(item["pending"] for item in w.lease["items"])


def test_successful_grant_with_lost_readback_is_recovered_from_journal(w, monkeypatch):
    original = grants._uc
    fail = True

    def intermittent(*args, **kwargs):
        nonlocal fail
        if w.direct and fail:
            fail = False
            raise TimeoutError
        return original(*args, **kwargs)

    monkeypatch.setattr(grants, "_uc", intermittent)
    with pytest.raises(TimeoutError):
        w.access().provision(w.profile)
    assert w.direct == {(LEFT, CAT, "USE_CATALOG")}
    w.access().release()
    assert not w.direct


def test_admin_restoration_after_revoke_is_not_a_second_cleanup_target(w, monkeypatch):
    w.lease["items"] = [{"app": LEFT, "id": "101", "added": ["warehouse"]}]
    w.levels[LEFT] = "CAN_USE"
    original = w.warehouses.get_permissions
    fail = True

    def lost(**kwargs):
        nonlocal fail
        if fail and LEFT not in w.levels:
            fail = False
            raise TimeoutError
        return original(**kwargs)

    monkeypatch.setattr(w.warehouses, "get_permissions", lost)
    with pytest.raises(ReaderError, match="cleanup"):
        w.access().release()
    assert not w.levels
    w.levels[LEFT] = "CAN_USE"
    writes = w.events.copy()
    with pytest.raises(ReaderError, match="cleanup"):
        w.access().release()
    assert w.events == writes and w.levels == {LEFT:"CAN_USE"}


def test_model_access_cannot_restore_a_killed_service(w):
    w.killed = True
    with pytest.raises(ReaderError,match="model"):
        w.access().provision(w.profile)
    w.access().release()
    assert not w.direct and not w.model_members and not w.secrets and not w.levels


@pytest.mark.parametrize("inherited", [False, True])
def test_rejects_independent_execution_access_and_leaves_it_alone(w, inherited):
    grants = w.effective if inherited else w.direct
    grants.add((LEFT, MODEL, "EXECUTE"))
    with pytest.raises(ReaderError, match="model"):
        w.access().provision(w.profile)
    w.access().release()
    assert not w.events and grants == {(LEFT, MODEL, "EXECUTE")}


def test_only_a_published_single_service_reader_group_is_eligible(w):
    import hashlib
    def plan(killed, selected):
        files = {
            "config/prod/kit.yaml": f'catalog: "kit"\nworkspace_id: "42"\nterraform:\n  model_service_users: []\n  study_reader_model_services: ["{selected}"]\n'.encode(),
            "config/prod/kill-switch.json": json.dumps({"killed_model_services":killed}).encode(),
            "config/prod/coding-agent-config.json": json.dumps({"enabled_agents":[
                {"agent":"CODING_AGENT_CODEX","config":{"models":{"model_services":["kit.cap_gateway.coding_astra"]}}}
            ]}).encode(),
        }
        files["INPUTS"] = "".join(f"100644 {hashlib.sha256(v).hexdigest()} {k}\n" for k,v in files.items()).encode()
        digest = hashlib.sha256(files["INPUTS"]).hexdigest()
        w.get_workspace_id = lambda:42
        w.workspace = SimpleNamespace(download=lambda *a, **kw: io.BytesIO(json.dumps({
            "status":"finished","environment":"prod","inputs_digest":digest}).encode()))
        w.files = SimpleNamespace(download=lambda path:SimpleNamespace(
            contents=io.BytesIO(files[path.split(digest+"/")[1]])))
        return grants.model_group(w, REQ, w.profile["model"], "/Workspace/Users/operator/kit", EVAL)

    assert plan([], "coding_astra") == MODEL_ROLE
    for disabled, role in ((["coding_astra"], "coding_astra"), ([], "coding_default")):
        with pytest.raises(ReaderError, match="model"):
            plan(disabled, role)
    w.killed = True
    with pytest.raises(ReaderError,match="model"):
        plan([], "coding_astra")
    assert not w.events
