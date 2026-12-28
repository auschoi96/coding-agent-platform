"""Exercise the SDK 0.168.0 readers through a synthetic, GET-only transport."""

import json
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID

import pytest
from databricks.sdk.errors import NotFound, PermissionDenied
from databricks.sdk.service import catalog, iam, jobs, sql

from harnessops.errors import CliError
from harnessops.reader_plan import METASTORE_BLOCK, build_reader_plan


def uid(index):
    return str(UUID(int=index))


NOW = 1_800_000_000
OPERATOR = "operator@example.invalid"
WAREHOUSE = "0123456789abcdef"
MODEL = "kit.cap_gateway.coding_astra"
MODEL_GROUP = "cap-study-model-123-prod-coding_astra"
CONTROLLER = "cap-studio-reader-access"
STORE = uid(900)
LEFT, RIGHT = uid(1), uid(2)
CURRENT, MODELED = ("First Reader", "original"), ("Second Reader", "curated")
PRIVATE = "protected.tests.answers"
SCIM = "/api/2.0/preview/scim/v2/"
ACCOUNT_GROUPS = "/api/2.0/account/scim/v2/Groups"
UC = "/api/2.1/unity-catalog/"


def grant(principal, *privileges):
    return {"principal": principal, "privileges": [{"privilege": p} for p in privileges]}


class Metadata:
    _cfg = SimpleNamespace(workspace_id="123")

    def __init__(self):
        self.calls = []
        self.ws = SimpleNamespace(
            get_workspace_id=lambda: 123,
            current_user=iam.CurrentUserAPI(self),
            service_principals=iam.ServicePrincipalsAPI(self),
            groups=iam.GroupsAPI(self),
            warehouses=sql.WarehousesAPI(self),
            jobs=jobs.JobsAPI(self),
            metastores=catalog.MetastoresAPI(self),
            catalogs=catalog.CatalogsAPI(self),
            schemas=catalog.SchemasAPI(self),
            tables=catalog.TablesAPI(self),
            ai_gateway=catalog.AiGatewayAPI(self),
            api_client=self,
        )
        self.args = {
            "registration": {
                "workspace": "123",
                "warehouse": WAREHOUSE,
                "suite": "envs/prod/suites/example.yaml",
                "model": "openai/" + MODEL,
            },
            "study_id": "example",
            "current": CURRENT,
            "modeled": MODELED,
            "protected": [PRIVATE],
            "minutes": 30,
            "expires_at": NOW + 7200,
            "now": NOW,
        }
        self.worker = [
            "evals/harbor/cap_harbor/reader_controller.py",
            "--run",
            "{{job.run_id}}",
            "--catalog",
            "kit",
            "--env",
            "prod",
            "--warehouse",
            WAREHOUSE,
            "--ci-id",
            uid(10),
            "--eval-id",
            uid(11),
            "--trial-id",
            uid(12),
        ]
        self.principals = [
            {
                "displayName": name,
                "id": str(i),
                "applicationId": uid(i),
                "active": True,
                "entitlements": [{"value": "workspace-access"}, {"value": "databricks-sql-access"}],
            }
            for i, name in enumerate((CURRENT[0], MODELED[0]), 1)
        ]
        self.acl = [{"user_name": OPERATOR, "all_permissions": [{"permission_level": "IS_OWNER"}]}]
        self.responses = {
            SCIM + "Me": {"id": "92", "userName": OPERATOR, "active": True},
            "/api/2.2/jobs/list": {"jobs": [{"job_id": 85}]},
            "/api/2.2/jobs/get": {
                "job_id": 85,
                "run_as_user_name": uid(10),
                "settings": {
                    "name": CONTROLLER,
                    "max_concurrent_runs": 1,
                    "tasks": [
                        {
                            "task_key": "manage",
                            "python_wheel_task": {
                                "package_name": "cap_kit_evals",
                                "entry_point": "run",
                                "parameters": self.worker,
                            },
                        }
                    ],
                },
            },
            "/api/2.0/sql/warehouses/" + WAREHOUSE: {"id": WAREHOUSE, "name": "cap-evals"},
            "/api/2.0/permissions/warehouses/" + WAREHOUSE: {"access_control_list": self.acl},
            UC + "current-metastore-assignment": {"workspace_id": 123, "metastore_id": STORE},
            UC + "metastore_summary": {"owner": "metastore-owner", "metastore_id": STORE},
            UC + "model-services/" + MODEL: {
                "name": "model-services/" + MODEL,
                "metastore_id": STORE,
                "effective_owner": uid(10),
            },
        }
        self.schemas = {}
        self.tables = {}
        for i, (name, schema) in enumerate(
            [("kit", "cap_gateway"), ("original", "sales"), ("curated", "sales"), ("protected", "tests")]
        ):
            self.responses[UC + "catalogs/" + name] = {
                "name": name,
                "owner": OPERATOR,
                "catalog_type": "MANAGED_CATALOG",
                "metastore_id": STORE,
            }
            parent = f"{name}.{schema}"
            row = {
                "name": schema,
                "full_name": parent,
                "catalog_name": name,
                "owner": OPERATOR,
                "schema_id": uid(i + 100),
                "metastore_id": STORE,
            }
            self.schemas[name] = [row]
            self.responses[UC + "schemas/" + parent] = row
            self.tables[parent] = []
        self.add_table("original.sales.items")
        self.add_table("original.sales.unassigned")
        self.add_table("curated.sales.orders", "VIEW")
        self.add_table(PRIVATE)
        self.effective = {
            (LEFT, "original"): [grant(LEFT, "USE_CATALOG")],
            (LEFT, "original.sales"): [grant(LEFT, "USE_SCHEMA")],
            (LEFT, "original.sales.items"): [grant(LEFT, "SELECT")],
            (RIGHT, "curated"): [grant(RIGHT, "USE_CATALOG")],
            (RIGHT, "curated.sales"): [grant(RIGHT, "USE_SCHEMA")],
            (RIGHT, "curated.sales.orders"): [grant(RIGHT, "SELECT")],
        }
        self.direct = {}
        self.pages = {}

    def add_table(self, full_name, kind="MANAGED"):
        parent, name = full_name.rsplit(".", 1)
        cat, schema = parent.split(".")
        row = {
            "name": name,
            "full_name": full_name,
            "catalog_name": cat,
            "schema_name": schema,
            "table_type": kind,
            "table_id": uid(300 + sum(map(len, self.tables.values()))),
            "owner": OPERATOR,
            "metastore_id": STORE,
        }
        self.tables[parent].append(row)
        self.responses[UC + "tables/" + full_name] = row

    def do(self, method, path, *, query=None, headers=None):
        query = query or {}
        self.calls.append((method, path, dict(query)))
        assert method == "GET"
        if path == "/api/2.2/jobs/list":
            assert query["name"] == CONTROLLER
        if path == SCIM + "ServicePrincipals":
            return {
                "Resources": [
                    row
                    for row in self.principals
                    if query["filter"] == f'displayName eq "{row["displayName"]}"' and query["startIndex"] == 1
                ]
            }
        if path.startswith(SCIM + "ServicePrincipals/"):
            return next(p for p in self.principals if p["id"] == path.split("/")[-1])
        if path == UC + "schemas":
            assert query["include_browse"] is True
            return {"schemas": self.schemas[query["catalog_name"]]}
        if path == UC + "tables":
            assert query["include_browse"] and query["omit_columns"] and query["omit_properties"]
            key = query["catalog_name"] + "." + query["schema_name"]
            if (key, query.get("page_token")) in self.pages:
                return self.pages[key, query.get("page_token")]
            return {"tables": self.tables[key]}
        if path.startswith((UC + "effective-permissions/", UC + "permissions/")):
            api, kind, name = path[len(UC) :].split("/")
            assert kind == (
                "metastore"
                if name == STORE
                else "model_service"
                if ".cap_gateway." in name
                else ("catalog", "schema", "table")[name.count(".")]
            )
            assert query["max_results"] == 0
            key = (query["principal"], name)
            if (key, query.get("page_token")) in self.pages:
                return self.pages[key, query.get("page_token")]
            rows = (self.direct if api == "permissions" else self.effective).get(key, [])
            if isinstance(rows, Exception):
                raise rows
            return {"privilege_assignments": rows} if rows else {}
        if path not in self.responses:
            raise AssertionError("unexpected SDK request")
        result = self.responses[path]
        if isinstance(result, Exception):
            raise result
        return result

    def build(self, **changes):
        return build_reader_plan(self.ws, **(self.args | changes))


@pytest.fixture()
def metadata():
    return Metadata()


@pytest.mark.parametrize("owner", ["account users", "Account Users", "  AcCoUnT USERs\t", "\naccount users "])
def test_system_owner_stops_before_controller_reader_or_inventory_checks(metadata, owner):
    metadata.responses[UC + "metastore_summary"]["owner"] = owner
    assert refuses(metadata) == METASTORE_BLOCK
    assert [path for _, path, _ in metadata.calls] == [
        SCIM + "Me", UC + "current-metastore-assignment", UC + "metastore_summary",
    ]


def assert_metastore_scope(metadata, *groups):
    expected = {LEFT, RIGHT, "account users", MODEL_GROUP, *groups}
    for api in ("permissions", "effective-permissions"):
        reads = [q["principal"] for _, path, q in metadata.calls if path == UC + api + "/metastore/" + STORE]
        assert set(reads) == expected and len(reads) == len(expected)


def grading_table(metadata):
    table = metadata.responses[UC + "tables/" + PRIVATE]
    table.update(data_source_format="DELTA", columns=[
        {"name": name, "type_text": "int" if name == "prec" else "string"}
        for name in ("question_id", "answer", "unit", "prec")
    ])
    return table


@pytest.mark.parametrize("owner", ["  Account Users ", "independent-admins", None])
def test_real_planner_pins_the_single_protected_table_and_scoped_profile(metadata, owner):
    metadata.responses[UC + "metastore_summary"]["owner"] = owner
    table = grading_table(metadata)
    profile, report = metadata.build(protected_grading=True, restricted_sandbox=True)
    assert profile["restricted_sandbox"] is True and "allow_synthetic_names" not in profile
    assert profile.get("controlled_query") is (True if owner == "  Account Users " else None)
    assert profile["grading"] == {"table_id": table["table_id"]}
    assert [r["application_id"] for r in profile["readers"]] == [LEFT, RIGHT]
    assert report["runtimeCheckRequired"] is True
    assert ("broadMetastoreOwner" in report) == (owner == "  Account Users ")
    assert "broadMetastoreOwner" not in profile
    for path in ("metastore_summary", "tables/" + PRIVATE):
        assert sum(resource == UC + path for _, resource, _ in metadata.calls) == 1
    assert_metastore_scope(metadata)


@pytest.mark.parametrize("option", [False, 1, "true", [], True])
def test_controlled_query_requires_literal_true_restricted_grading_and_astra(metadata, option):
    grading_table(metadata)
    refuses(metadata, protected_grading=True, controlled_query=option)
    if option is True:
        metadata.args["registration"]["model"] = "anthropic/kit.cap_gateway.coding_default"
    refuses(metadata, protected_grading=True, restricted_sandbox=True, controlled_query=option)
    assert not metadata.calls


def test_explicit_controlled_query_changes_only_the_private_policy(metadata):
    grading_table(metadata)
    restricted = metadata.build(protected_grading=True, restricted_sandbox=True)
    controlled = metadata.build(protected_grading=True, restricted_sandbox=True, controlled_query=True)
    assert controlled == ({**restricted[0], "controlled_query": True}, restricted[1])
    assert controlled[0]["version"] == 1 and "controlled_query" not in restricted[0]


@pytest.mark.parametrize("options", [
    {"restricted_sandbox": True}, {"restricted_sandbox": 1, "protected_grading": True},
    {"restricted_sandbox": False, "protected_grading": True}, {"protected_grading": True},
])
def test_no_unprotected_or_legacy_owner_exception(metadata, options):
    metadata.responses[UC + "metastore_summary"]["owner"] = "account users"
    grading_table(metadata)
    message = refuses(metadata, **options)
    if "restricted_sandbox" not in options:
        assert "--prepare-readers" in message
    assert not any(path.endswith("/tables/" + PRIVATE) for _, path, _ in metadata.calls)


@pytest.mark.parametrize("fault", ["owner", "delegation", "cross-read", "key-read", "wrong-format", "missing-column"])
def test_restricted_scope_does_not_waive_other_isolation_or_grading_checks(metadata, fault):
    table = grading_table(metadata)
    metadata.responses[UC + "metastore_summary"]["owner"] = "account users"
    if fault == "owner":
        metadata.responses[UC + "metastore_summary"]["owner"] = LEFT
    elif fault == "delegation":
        metadata.effective[RIGHT, STORE] = [grant(RIGHT, "MANAGE")]
    elif fault == "cross-read":
        metadata.effective[LEFT, "curated.sales.orders"] = [grant(LEFT, "SELECT")]
    elif fault == "key-read":
        metadata.effective[RIGHT, PRIVATE] = [grant(RIGHT, "SELECT")]
    elif fault == "wrong-format":
        table["data_source_format"] = "CSV"
    else:
        table["columns"].pop()
    refuses(metadata, protected_grading=True, restricted_sandbox=True)


def test_protected_prepare_runs_the_real_planner_even_without_broad_owner_hint(metadata, monkeypatch, tmp_path):
    from harnessops import design, reader_request

    metadata.responses[UC + "metastore_summary"]["owner"] = "account users"
    grading_table(metadata)
    metadata.ws.config = SimpleNamespace(host="https://example.invalid")
    client = SimpleNamespace(user=OPERATOR, workspace_url=metadata.ws.config.host, workspace_id="123")
    study = {
        "study_id": "example", "revision_num": 1, "status": "draft", "owner_user": OPERATOR,
        "purpose_brief": {"execution": {"kind": "data", "verification": "live_workspace", "harness": "codex"}},
        "claims_matrix": {"suite_name": metadata.args["registration"]["suite"],
                          "rows": [{"protected_answer": {"question_id": f"q{i}"}} for i in range(7)]},
    }
    before = json.dumps(study)
    access = {"studyId": "example", "state": "missing", "revision": 1, "protectedGrading": True,
              "registration": metadata.args["registration"]}
    client.get = lambda path: access if path.endswith("/reader-access") else {"study": study, "canEdit": True}
    args = SimpleNamespace(profile="team", study_id="example", prepare_readers=True, format="text", non_interactive=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(reader_request, "_workspace", lambda *a: metadata.ws)
    monkeypatch.setattr(reader_request, "_human", lambda ws: OPERATOR)
    monkeypatch.setattr(reader_request, "_inputs", lambda: (CURRENT, MODELED, [PRIVATE], 30))
    monkeypatch.setattr(reader_request.time, "time", lambda: NOW)

    def confirm(args, label, details, phrase, attestation):
        assert details["visibilityScope"] == design.CONTROLLED_QUERY_NOTICE
        assert details["restrictedSandbox"] is details["controlledQuery"] is True
        assert phrase == "save request " + details["profileDigest"][:12] and not attestation

    monkeypatch.setattr(reader_request, "review", confirm)
    result = design.access(args, client)
    profile = json.loads(Path(result["localRequest"]).read_bytes())
    assert profile["controlled_query"] is True and result["controlledQuery"] is True
    assert profile["restricted_sandbox"] is True and "grading" in profile and json.dumps(study) == before
    assert sum(path == UC + "metastore_summary" for _, path, _ in metadata.calls) == 2  # before and after review
    args.allow_synthetic_names = True
    with pytest.raises(CliError, match="without --allow-synthetic-names"):
        design.access(args, client)


@pytest.mark.parametrize("owner", [None, "account users admin", "ops-account users", "account  users"])
def test_unassigned_or_different_owner_still_checks_both_readers(metadata, owner):
    summary = metadata.responses[UC + "metastore_summary"]
    if owner is None:
        del summary["owner"]  # The SDK represents no assigned administrator as None.
    else:
        summary["owner"] = owner
    assert not metadata.build()[1]["warnings"]
    assert sum(path == UC + "metastore_summary" for _, path, _ in metadata.calls) == 1
    assert_metastore_scope(metadata)


@pytest.mark.parametrize("owner", [False, 1, {}, [], "", " ", "other\nowner", " ambiguous "])
def test_malformed_owner_is_not_treated_as_unassigned_or_the_system_group(metadata, owner):
    metadata.responses[UC + "metastore_summary"]["owner"] = owner
    assert refuses(metadata) != METASTORE_BLOCK
    assert metadata.calls[-1][1] == UC + "metastore_summary"


@pytest.mark.parametrize("failure", [PermissionDenied("private-error"), NotFound("private-error"), TimeoutError("private-error")])
def test_unreadable_summary_stops_without_claiming_a_specific_owner(metadata, failure):
    metadata.responses[UC + "metastore_summary"] = failure
    assert refuses(metadata) != METASTORE_BLOCK
    assert metadata.calls[-1][1] == UC + "metastore_summary"


@pytest.mark.parametrize("owner", ["metastore-owner", None])
@pytest.mark.parametrize("reader", [LEFT, RIGHT])
def test_metastore_privileges_are_checked_regardless_of_ownership(metadata, owner, reader):
    metadata.responses[UC + "metastore_summary"]["owner"] = owner
    metadata.effective[reader, STORE] = [grant(reader, "CREATE_CATALOG")]
    with pytest.raises(CliError):
        metadata.build()


def test_principal_filters_can_return_the_universal_metastore_assignment(metadata):
    grading_table(metadata)
    metadata.responses[UC + "metastore_summary"]["owner"] = "account users"
    for principal in (LEFT, RIGHT, "account users", MODEL_GROUP):
        metadata.direct[principal, STORE] = [
            {"principal": "account users", "principal_id": "9", "privileges": ["USE_MARKETPLACE_ASSETS"]}]
        metadata.effective[principal, STORE] = [grant("account users", "USE_MARKETPLACE_ASSETS")]
    profile, _ = metadata.build(protected_grading=True, restricted_sandbox=True)
    assert profile["restricted_sandbox"] is True
    metadata.direct[MODEL_GROUP, STORE][0]["privileges"].append("MANAGE")
    assert "isolated" in refuses(metadata, protected_grading=True, restricted_sandbox=True)
    metadata.direct[MODEL_GROUP, STORE] = [{"principal": "unreviewed", "privileges": ["USE_MARKETPLACE_ASSETS"]}]
    with pytest.raises(CliError, match="permission metadata"):
        metadata.build(protected_grading=True, restricted_sandbox=True)


def test_partial_object_access_produces_private_policy_and_aggregate_counts(metadata, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "evals" / "harbor"))
    from cap_harbor.reader_policy import validate_profile

    profile, report = metadata.build()
    assert validate_profile(json.dumps(profile).encode(), "123", "kit", "prod", "example", now=NOW) == profile
    assert profile["readers"] == [
        {"application_id": LEFT, "label": CURRENT[0], "tables": ["original.sales.items"], "domain": "tools"},
        {"application_id": RIGHT, "label": MODELED[0], "tables": ["curated.sales.orders"], "domain": "tools"},
    ]
    assert profile["protected"] == [PRIVATE]
    assert report == {
        "state": "needs_setup",
        "enrollment": "missing",
        "modelOptIn": "required",
        "modelGroupExecute": False,
        "objects": {"current": 1, "modeled": 1, "protected": 1},
        "temporaryGrants": {"warehouse": 2, "catalog": 2, "schema": 2},
        "temporaryModelGroupMemberships": 2,
        "runtimeCheckRequired": True,
        "inventoryScope": "visible_verified_objects",
        "inventoryComplete": True,
        "warnings": [],
    }
    assert all(method == "GET" for method, _, _ in metadata.calls)
    assert not any("statement" in path or "inference" in path for _, path, _ in metadata.calls)


def refuses(m, **kwargs):
    with pytest.raises(CliError) as caught:
        m.build(**kwargs)
    text = str(caught.value)
    for private in (OPERATOR, LEFT, RIGHT, CURRENT[0], MODELED[0], PRIVATE, "original.sales", MODEL, "private-error"):
        assert private not in text
    assert all(method == "GET" for method, _, _ in m.calls)
    return text


def reader_group(m):
    group = "Scoped Readers"
    m.principals[0]["groups"] = [{"display": "users"}, {"display": group, "value": "8"}]
    m.responses[SCIM + "Groups/8"] = {"displayName": group, "id": "8"}
    m.responses[ACCOUNT_GROUPS + "/8"] = {"displayName": group, "id": "8", "members": [{"value": "1"}]}
    return group


@pytest.mark.parametrize("principal", [LEFT, "Scoped Readers", "account users", MODEL_GROUP])
@pytest.mark.parametrize("direct", [True, False])
def test_restricted_plan_rejects_metastore_grants_even_when_reader_filter_omits_them(metadata, principal, direct):
    reader_group(metadata)
    metadata.responses[UC + "metastore_summary"]["owner"] = "account users"
    grading_table(metadata)
    if direct:
        metadata.direct[principal, STORE] = [{"principal": principal, "privileges": ["MANAGE"]}]
    else:
        metadata.effective[principal, STORE] = [grant(principal, "MANAGE")]
    assert "isolated" in refuses(metadata, protected_grading=True, restricted_sandbox=True)


@pytest.mark.parametrize("change", [{"groups": [{"value": "99"}]}, {"members": []}])
def test_plan_requires_verified_non_nested_account_membership(metadata, change):
    reader_group(metadata)
    metadata.responses[ACCOUNT_GROUPS + "/8"].update(change)
    assert "group memberships" in refuses(metadata)


def test_scoped_group_and_existing_execution_access_are_counted_once(metadata):
    m = metadata
    group = reader_group(m)
    m.effective[LEFT, STORE] = [grant(group, "USE_MARKETPLACE_ASSETS")]
    m.direct["account users", STORE] = [{"principal": "account users", "privileges": ["USE_MARKETPLACE_ASSETS"]}]
    m.effective["account users", STORE] = [grant("account users", "USE_MARKETPLACE_ASSETS")]
    m.effective[LEFT, "original.sales.items"] = [grant(group, "SELECT")]
    m.effective[LEFT, "kit"] = [grant(group, "USE_CATALOG")]
    m.effective[LEFT, "kit.cap_gateway"] = [grant(group, "USE_SCHEMA")]
    m.effective[RIGHT, "kit"] = [grant(RIGHT, "USE_CATALOG")]
    m.direct[MODEL_GROUP, MODEL] = [{"principal": MODEL_GROUP, "privileges": ["EXECUTE"]}]
    m.acl.append({"group_name": group, "all_permissions": [{"permission_level": "CAN_USE", "inherited": True}]})
    m.acl.append({"service_principal_name": LEFT, "all_permissions": [{"permission_level": "CAN_USE"}]})
    profile, report = m.build()
    assert profile["readers"][0]["tables"] == ["original.sales.items"]
    assert report["temporaryGrants"] == {"warehouse": 1, "catalog": 0, "schema": 1}
    assert report["modelGroupExecute"] is True and report["modelOptIn"] == "verify"
    assert report["state"] == "needs_setup"
    assert group not in json.dumps(report)
    assert_metastore_scope(m, group)


def test_other_supported_service_and_reused_suite(metadata):
    model = "kit.cap_gateway.coding_default"
    metadata.args["registration"].update(model="anthropic/" + model, suite="envs/prod/suites/reused.yaml")
    metadata.responses[UC + "model-services/" + model] = {
        "name": "model-services/" + model,
        "metastore_id": STORE,
        "effective_owner": uid(10),
    }
    profile, _ = metadata.build(minutes=15, expires_at=NOW + 901)
    assert profile["model"] == "anthropic/" + model
    assert profile["suite"] == "envs/prod/suites/reused.yaml"
    assert profile["expires_at"] == NOW + 901


@pytest.mark.parametrize(
    "changes",
    [
        {"study_id": "../outside"},
        {"current": ('unsafe" or *', "original")},
        {"current": ("cap-trial", "original")},
        {"modeled": ("APP-example", "curated")},
        {"modeled": ("Databricks Reader", "curated")},
        {"current": ("first reader", "curated")},
        {"modeled": ("first READER", "curated")},
        {"current": ("Reader", "system")},
        {"modeled": ("Reader", "kit")},
        {"modeled": ("Reader", "hive_metastore")},
        {"modeled": ("Reader", "UPPER")},
        {"modeled": ("Reader", "curated.extra")},
        {"protected": []},
        {"protected": [PRIVATE, PRIVATE]},
        {"protected": ["original.sales.checks"]},
        {"protected": ["samples.test.checks"]},
        {"protected": ["private.tests.%checks"]},
        {"protected": ["private.tests"]},
        {"minutes": 14},
        {"minutes": 241},
        {"minutes": True},
        {"minutes": 30.0},
        {"expires_at": NOW + 1800},
        {"expires_at": False},
        {"expires_at": 2**53},
        {"now": float("nan")},
        {"now": True},
    ],
)
def test_invalid_request_rejected_before_any_metadata(metadata, changes):
    refuses(metadata, **changes)
    assert not metadata.calls


@pytest.mark.parametrize(
    "changes",
    [
        {"warehouse": "not-a-warehouse"},
        {"model": "openai/kit.cap_gateway.coding_default"},
        {"model": "anthropic/kit.cap_gateway.coding_astra"},
        {"model": "openai/system.cap_gateway.coding_astra"},
        {"model": "openai/kit.other.coding_astra"},
        {"model": "openai/kit.cap_gateway.something_else"},
        {"workspace": 123},
        {"suite": "envs/../suites/example.yaml"},
        {"unexpected": True},
    ],
)
def test_malformed_registration_rejected_before_any_metadata(metadata, changes):
    metadata.args["registration"].update(changes)
    refuses(metadata)
    assert not metadata.calls


@pytest.mark.parametrize(
    "change",
    [
        lambda m: m.args["registration"].update(workspace="456"),
        lambda m: m.args["registration"].update(suite="envs/dev/suites/example.yaml"),
        lambda m: m.args["registration"].update(model="openai/other.cap_gateway.coding_astra"),
        lambda m: m.responses[SCIM + "Me"].update(userName=LEFT),
        lambda m: m.responses[SCIM + "Me"].update(active=False),
        lambda m: m.responses[UC + "current-metastore-assignment"].update(workspace_id=234),
        lambda m: m.responses[UC + "metastore_summary"].update(metastore_id=uid(300)),
        lambda m: m.responses[UC + "metastore_summary"].update(owner=LEFT),
        lambda m: m.responses["/api/2.2/jobs/list"]["jobs"].append({"job_id": 97}),
        lambda m: m.responses["/api/2.2/jobs/get"].update(run_as_user_name=LEFT),
        lambda m: m.worker.extend(["--catalog", "kit"]),
        lambda m: m.responses["/api/2.0/sql/warehouses/" + WAREHOUSE].update(name="other"),
        lambda m: m.responses["/api/2.0/sql/warehouses/" + WAREHOUSE].update(id="b" * 16),
        lambda m: m.responses[UC + "model-services/" + MODEL].update(name="another"),
        lambda m: m.responses[UC + "model-services/" + MODEL].update(effective_owner=RIGHT),
        lambda m: m.responses[UC + "catalogs/kit"].update(owner=RIGHT),
        lambda m: m.responses[UC + "schemas/kit.cap_gateway"].update(owner=LEFT),
    ],
)
def test_untrusted_target_and_owners_cannot_supply_authority(metadata, change):
    change(metadata)
    refuses(metadata)


@pytest.mark.parametrize(
    "change",
    [
        lambda m: m.principals.append({**m.principals[0], "id": "99"}),
        lambda m: m.principals[0].update(active=False),
        lambda m: m.principals[0].update(applicationId=RIGHT),
        lambda m: m.principals[0].update(applicationId=uid(11)),
        lambda m: m.principals[0].update(applicationId="unverified"),
        lambda m: m.principals[0].update(id="0"),
        lambda m: m.principals[0].update(roles=[{"value": "account_admin"}]),
        lambda m: m.principals[0].update(groups=[{"display": "Admins"}]),
        lambda m: m.principals[0].update(groups=[{"value": "4"}]),
        lambda m: m.principals[0].update(groups=[{"display": MODEL_GROUP, "value": "9"}]),
        lambda m: m.principals[0]["entitlements"].pop(),
        lambda m: m.principals[0]["entitlements"].append({"value": "allow-cluster-create"}),
    ],
)
def test_two_dedicated_unambiguous_principals_are_mandatory(metadata, change):
    change(metadata)
    refuses(metadata)


@pytest.mark.parametrize(
    "extra",
    [
        {"groups": [{"display": "admins"}]},
        {"entitlements": [{"value": "allow-instance-pool-create"}]},
        {"roles": [{"value": "account_admin"}]},
        {"displayName": "different"},
    ],
)
def test_membership_cannot_hide_broad_or_unverified_roles(metadata, extra):
    metadata.principals[0]["groups"] = [{"value": "8", "display": "dedicated"}]
    metadata.responses[SCIM + "Groups/8"] = {"id": "8", "displayName": "dedicated", **extra}
    metadata.responses[ACCOUNT_GROUPS + "/8"] = {"id": "8", "displayName": "dedicated", "members": [{"value": "1"}]}
    refuses(metadata)


@pytest.mark.parametrize(
    "app,resource,rights",
    [
        (LEFT, "original", []),
        (LEFT, "original", ["USE_CATALOG", "SELECT"]),
        (LEFT, "original", ["USE_CATALOG", "MANAGE"]),
        (LEFT, "original.sales", []),
        (LEFT, "original.sales", ["USE_SCHEMA", "SELECT"]),
        (LEFT, "original.sales", ["ALL_PRIVILEGES"]),
        (LEFT, "original.sales.items", []),
        (LEFT, "original.sales.items", ["SELECT", "MODIFY"]),
        (LEFT, "original.sales.items", ["SELECT", "UNRECOGNIZED"]),
        (LEFT, "original.sales.unassigned", ["MANAGE"]),
        (RIGHT, "original", ["BROWSE"]),
        (RIGHT, "original.sales", ["USE_SCHEMA"]),
        (RIGHT, "original.sales.unassigned", ["SELECT"]),
        (LEFT, "curated", ["USE_CATALOG"]),
        (LEFT, "curated.sales.orders", ["SELECT"]),
        (RIGHT, "protected", ["USE_CATALOG"]),
        (LEFT, "protected.tests", ["USE_SCHEMA"]),
        (LEFT, PRIVATE, ["SELECT"]),
        (RIGHT, PRIVATE, ["BROWSE"]),
        (LEFT, "kit", ["USE_CATALOG", "CREATE_SCHEMA"]),
        (LEFT, "kit.cap_gateway", ["EXECUTE"]),
        (RIGHT, MODEL, ["EXECUTE"]),
        (RIGHT, MODEL, ["ALL_PRIVILEGES"]),
        (RIGHT, MODEL, ["MANAGE"]),
        (RIGHT, MODEL, ["UNKNOWN"]),
    ],
)
def test_no_excess_permissions_or_missing_parent_traversal(metadata, app, resource, rights):
    metadata.effective[app, resource] = [grant(app, *rights)] if rights else []
    refuses(metadata)


@pytest.mark.parametrize("principal", [LEFT, "users", "account users", "some-other-group"])
def test_inherited_model_execution_is_never_temporary(metadata, principal):
    metadata.effective[LEFT, MODEL] = [grant(principal, "EXECUTE")]
    refuses(metadata)


@pytest.mark.parametrize(
    "resource,privilege", [("kit", "USE_CATALOG"), ("kit.cap_gateway", "USE_SCHEMA"), (MODEL, "EXECUTE")]
)
def test_direct_permissions_cannot_be_hidden_by_empty_effective_response(metadata, resource, privilege):
    metadata.direct[LEFT, resource] = [{"principal": LEFT, "privileges": [privilege]}]
    refuses(metadata)


@pytest.mark.parametrize(
    "grantee", [{"group_name": "users"}, {"group_name": "account users"}, {"service_principal_name": RIGHT}]
)
@pytest.mark.parametrize("level", ["CAN_MANAGE", "CAN_MONITOR", "IS_OWNER", "UNKNOWN"])
def test_inherited_or_direct_broad_warehouse_access(metadata, grantee, level):
    metadata.acl.append({**grantee, "all_permissions": [{"permission_level": level}]})
    refuses(metadata)


def test_model_opt_in_absence_and_access_failure_are_different(metadata):
    assert metadata.build()[1]["modelOptIn"] == "required"
    metadata.responses[UC + "model-services/" + MODEL] = PermissionDenied("private-error")
    assert "permission" in refuses(metadata)
    metadata.responses[UC + "model-services/" + MODEL] = NotFound("private-error")
    assert "metadata" in refuses(metadata)


@pytest.mark.parametrize(
    "rows",
    [
        [grant("unverified group", "SELECT")],
        [grant(LEFT, "SELECT"), grant(LEFT, "SELECT")],
        [{"principal": LEFT, "privileges": [{}]}],
        [
            {
                "principal": LEFT,
                "privileges": [
                    {"privilege": "SELECT", "inherited_from_name": "original.sales", "inherited_from_type": "SCHEMA"}
                ],
            }
        ],
        [{"principal": LEFT, "privileges": None}],
        [{}],
    ],
)
def test_ambiguous_or_inherited_select_cannot_prove_an_explicit_assignment(metadata, rows):
    metadata.effective[LEFT, "original.sales.items"] = rows
    refuses(metadata)


def test_scoped_operator_must_be_able_to_see_the_complete_catalog(metadata):
    metadata.responses[UC + "catalogs/original"]["owner"] = "another-owner"
    assert "inventory" in refuses(metadata)
    metadata.effective[OPERATOR, "original"] = [grant(OPERATOR, "BROWSE")]
    assert metadata.build()[1]["objects"]["current"] == 1


def limited_operator(m):
    m.responses[UC + "metastore_summary"]["owner"] = "independent-admins"
    m.effective[LEFT, STORE] = [grant("account users", "USE_MARKETPLACE_ASSETS")]
    m.effective[RIGHT, STORE] = [grant(RIGHT, "USE_MARKETPLACE_ASSETS")]
    m.responses[SCIM + "Me"]["groups"] = [{"display": "admins"}, {"display": "account users"}]
    m.responses[UC + "catalogs/original"].update(owner="data-owner", browse_only=True)
    m.schemas["original"][0].update(browse_only=True)
    m.tables["original.sales"][0].update(browse_only=True)


def test_workspace_admin_metadata_only_proposal_requires_inventory_warning_and_runtime_check(metadata):
    limited_operator(metadata)
    metadata.tables["curated.sales"][0]["table_type"] = "METRIC_VIEW"
    profile, report = metadata.build()
    assert profile["readers"][1]["tables"] == ["curated.sales.orders"]
    assert profile["readers"][0]["tables"] == ["original.sales.items"]
    assert report["inventoryScope"] == "visible_verified_objects"
    assert report["inventoryComplete"] is False
    assert report["runtimeCheckRequired"] is True
    assert report["state"] == "needs_setup"
    assert len(report["warnings"]) == 1
    assert any("completeness" in warning for warning in report["warnings"])
    assert_metastore_scope(metadata)
    assert not any(query.get("principal") == OPERATOR for _, _, query in metadata.calls)
    assert all(value not in json.dumps(report) for value in (LEFT, RIGHT, PRIVATE, OPERATOR, "curated", "original"))


def test_default_group_membership_is_never_proof_of_metadata_visibility(metadata):
    metadata.responses[SCIM + "Me"]["groups"] = [{"display": "account users"}]
    metadata.responses[UC + "catalogs/original"]["owner"] = "other"
    refuses(metadata)
    metadata.responses[UC + "catalogs/original"]["owner"] = OPERATOR
    _, report = metadata.build()
    assert report["inventoryComplete"] is True
    assert not report["warnings"]


@pytest.mark.parametrize(
    "change",
    [
        lambda m: m.responses[UC + "metastore_summary"].update(owner=LEFT),
        lambda m: m.responses[UC + "metastore_summary"].update(owner="users"),
        lambda m: m.effective.update({(LEFT, STORE): [grant(LEFT, "MANAGE")]}),
        lambda m: m.effective.update(
            {(RIGHT, STORE): [grant("account users", "USE_MARKETPLACE_ASSETS", "CREATE_CATALOG")]}
        ),
        lambda m: m.effective.update({(RIGHT, STORE): [grant(RIGHT, "UNKNOWN")]}),
        lambda m: m.responses[UC + "catalogs/original"].update(owner="account users"),
        lambda m: m.schemas["original"][0].update(owner=LEFT),
        lambda m: m.tables["original.sales"][0].update(owner="account users"),
        lambda m: m.tables["original.sales"][0].pop("owner"),
        lambda m: m.tables["original.sales"][0].pop("table_id"),
        lambda m: m.responses[UC + "tables/" + PRIVATE].update(browse_only=True),
        lambda m: m.effective.update({(LEFT, PRIVATE): [grant(LEFT, "SELECT")]}),
        lambda m: m.effective.update({(LEFT, MODEL): [grant(LEFT, "EXECUTE")]}),
        lambda m: m.effective.update({(LEFT, "curated"): [grant(LEFT, "USE_CATALOG")]}),
        lambda m: m.principals[0].update(groups=[{"display": "admins"}]),
        lambda m: m.pages.update({("original.sales", None): {"has_more": True, "tables": m.tables["original.sales"]}}),
    ],
)
def test_limited_proposal_does_not_waive_other_safeguards(metadata, change):
    limited_operator(metadata)
    change(metadata)
    refuses(metadata)


def test_paginated_tables_and_privileges_include_late_negative_evidence(metadata):
    rows = metadata.tables["original.sales"]
    metadata.pages["original.sales", None] = {"tables": [], "next_page_token": "second"}
    metadata.pages["original.sales", "second"] = {"tables": rows}
    key = (RIGHT, "original.sales.unassigned")
    metadata.pages[key, None] = {"next_page_token": "more"}
    metadata.pages[key, "more"] = {"privilege_assignments": []}
    assert metadata.build()[1]["objects"]["current"] == 1
    metadata.pages[key, "more"] = {"privilege_assignments": [grant(RIGHT, "SELECT")]}
    refuses(metadata)


@pytest.mark.parametrize(
    "page",
    [
        {"privilege_assignments": None},
        {"error_code": "private-error"},
        {"truncated": True},
        {"next_page_token": 3},
        {"next_page_token": "more"},
    ],
)
def test_incomplete_or_cyclic_permission_pages_are_not_denials(metadata, page):
    key = (LEFT, PRIVATE)
    metadata.pages[key, None] = {"next_page_token": "more"}
    metadata.pages[key, "more"] = page
    refuses(metadata)


@pytest.mark.parametrize(
    "change",
    [
        lambda m: m.tables["original.sales"].append(m.tables["original.sales"][0]),
        lambda m: m.tables["original.sales"][1].update(table_id=m.tables["original.sales"][0]["table_id"]),
        lambda m: m.tables["original.sales"][1].update(table_type="UNKNOWN"),
        lambda m: m.tables["original.sales"][1].update(name="other.table"),
        lambda m: m.tables["original.sales"][1].update(schema_name="another"),
        lambda m: m.tables["original.sales"][0].update(owner=LEFT),
        lambda m: m.tables["original.sales"][1].update(browse_only=True),
        lambda m: m.schemas["original"][0].update(owner=RIGHT),
        lambda m: m.schemas["original"][0].update(browse_only=True),
        lambda m: m.schemas["original"].append(m.schemas["original"][0]),
        lambda m: m.responses[UC + "tables/" + PRIVATE].update(deleted_at=123),
        lambda m: m.responses[UC + "tables/" + PRIVATE].update(full_name="other.schema.object"),
        lambda m: m.responses[UC + "tables/" + PRIVATE].update(table_id=m.tables["original.sales"][0]["table_id"]),
        lambda m: m.responses[UC + "tables/" + PRIVATE].update(metastore_id=uid(999)),
        lambda m: m.responses.update({UC + "tables/" + PRIVATE: NotFound("private-error")}),
        lambda m: m.acl.clear(),
    ],
)
def test_unverified_metadata_cannot_produce_a_partial_profile(metadata, change):
    change(metadata)
    refuses(metadata)


def test_object_limit_counts_protected_and_selected_only(metadata):
    for idx in range(61):
        name = f"original.sales.item_{idx}"
        metadata.add_table(name)
        metadata.effective[LEFT, name] = [grant(LEFT, "SELECT")]
    profile, report = metadata.build(minutes=240, expires_at=NOW + 14401)
    assert sum(report["objects"].values()) == 64
    assert profile["readers"][0]["tables"] == sorted(profile["readers"][0]["tables"])
    metadata.effective[LEFT, "original.sales.unassigned"] = [grant(LEFT, "SELECT")]
    assert "64" in refuses(metadata)


@pytest.mark.parametrize("extra", [{"has_more": True}, {"error_code": "private-error"}, {"next_page_token": 0}])
def test_partial_table_page_is_not_a_complete_inventory(metadata, extra):
    metadata.pages["original.sales", None] = {"tables": metadata.tables["original.sales"][:1], **extra}
    refuses(metadata)


def test_shared_data_group_is_not_isolated_even_if_other_response_is_empty(metadata):
    metadata.effective[LEFT, "original.sales.items"] = [grant("account users", "SELECT")]
    refuses(metadata)


@pytest.mark.parametrize(
    "entry",
    [
        {"user_name": LEFT},
        {"service_principal_name": CURRENT[0]},
        {"service_principal_name": RIGHT, "group_name": "users"},
        {"group_name": "users "},
    ],
)
def test_ambiguous_warehouse_acl_is_never_treated_as_missing(metadata, entry):
    metadata.acl.append({**entry, "all_permissions": [{"permission_level": "CAN_USE"}]})
    refuses(metadata)


@pytest.mark.parametrize("patch", [{"table_id": uid(981)}, {"table_type": "VIEW"}])
def test_inventory_changes_between_discovery_and_permission_read(metadata, patch):
    initial = metadata.do

    def replace(method, path, **kwargs):
        if path.endswith("effective-permissions/table/original.sales.items"):
            metadata.tables["original.sales"][0].update(patch)
        return initial(method, path, **kwargs)

    metadata.do = replace
    refuses(metadata)


@pytest.mark.parametrize(
    "patch", [{"applicationId": uid(987)}, {"roles": [{"value": "account_admin"}]}, {"active": False}]
)
def test_changed_identity_during_collection_invalidates_the_profile(metadata, patch):
    initial = metadata.do

    def replace(method, path, **kwargs):
        if path.endswith("effective-permissions/table/curated.sales.orders"):
            metadata.principals[0].update(patch)
        return initial(method, path, **kwargs)

    metadata.do = replace
    refuses(metadata)


def test_unreadable_dedicated_group_grant_is_not_reported_as_a_missing_opt_in(metadata):
    initial = metadata.do

    def deny(method, path, **kwargs):
        if path == UC + "permissions/model_service/" + MODEL and kwargs["query"]["principal"] == MODEL_GROUP:
            raise PermissionDenied("private-error " + MODEL_GROUP)
        return initial(method, path, **kwargs)

    metadata.do = deny
    assert "permission" in refuses(metadata)
    assert not any(path == ACCOUNT_GROUPS for _, path, _ in metadata.calls)


@pytest.mark.parametrize(
    "page",
    [
        {"totalResults": 0},
        {
            "totalResults": 0,
            "Resources": [],
            "startIndex": 1,
            "itemsPerPage": 0,
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
        },
    ],
)
def test_model_group_not_found_requires_confirmed_account_absence(metadata, page):
    metadata.direct[MODEL_GROUP, MODEL] = NotFound("private-error")
    metadata.responses[ACCOUNT_GROUPS] = page
    profile, report = metadata.build()
    assert profile["model"] == "openai/" + MODEL
    assert report["modelGroupMissing"] is True
    assert report["state"] == "needs_setup" and report["modelOptIn"] == "required"
    assert report["modelGroupExecute"] is False and report["runtimeCheckRequired"] is True
    assert MODEL_GROUP not in json.dumps(report)
    assert not any(q.get("principal") == MODEL_GROUP and path.endswith("/metastore/" + STORE)
                   for _, path, q in metadata.calls)
    assert [q for _, path, q in metadata.calls if path == ACCOUNT_GROUPS] == [
        {"filter": f'displayName eq "{MODEL_GROUP}"', "attributes": "id,displayName"}
    ]


@pytest.mark.parametrize(
    "page",
    [
        {},
        {"Resources": []},
        {"totalResults": False},
        {"totalResults": "0"},
        {"totalResults": 1, "Resources": []},
        {"totalResults": 0, "Resources": [{"id": "7", "displayName": MODEL_GROUP}]},
        {"totalResults": 0, "Resources": None},
        {"totalResults": 0, "schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"]},
        {"totalResults": 0, "itemsPerPage": True},
        {"totalResults": 0, "error_code": "private-error"},
        {"totalResults": 0, "next_page_token": "another"},
        PermissionDenied("private-error"),
        NotFound("private-error"),
    ],
)
def test_model_group_not_found_does_not_hide_unverifiable_scim(metadata, page):
    metadata.direct[MODEL_GROUP, MODEL] = NotFound("private-error")
    metadata.responses[ACCOUNT_GROUPS] = page
    refuses(metadata)


def test_unrelated_reader_permission_not_found_cannot_use_group_exception(metadata):
    metadata.direct[LEFT, MODEL] = NotFound("private-error")
    metadata.responses[ACCOUNT_GROUPS] = {"totalResults": 0}
    refuses(metadata)
    assert not any(path == ACCOUNT_GROUPS for _, path, _ in metadata.calls)


def test_missing_permission_continuation_never_proves_group_absence(metadata):
    metadata.pages[(MODEL_GROUP, MODEL), None] = {"next_page_token": "later"}
    metadata.direct[MODEL_GROUP, MODEL] = NotFound("private-error")
    metadata.responses[ACCOUNT_GROUPS] = {"totalResults": 0}
    refuses(metadata)
    assert not any(path == ACCOUNT_GROUPS for _, path, _ in metadata.calls)


def test_missing_group_cannot_mask_a_disappearing_model(metadata):
    metadata.direct[MODEL_GROUP, MODEL] = NotFound("private-error")
    metadata.responses[ACCOUNT_GROUPS] = {"totalResults": 0}
    initial = metadata.do

    def disappear(method, path, **kwargs):
        if path == ACCOUNT_GROUPS:
            metadata.responses[UC + "model-services/" + MODEL] = NotFound("private-error")
        return initial(method, path, **kwargs)

    metadata.do = disappear
    refuses(metadata)
    assert any(path == ACCOUNT_GROUPS for _, path, _ in metadata.calls)


def test_empty_cyclic_page_cannot_stall_the_inventory(metadata):
    metadata.pages["original.sales", None] = {"next_page_token": "cursor"}
    metadata.pages["original.sales", "cursor"] = {"next_page_token": "cursor"}
    refuses(metadata)


def inherited_select(principal, parent):
    assignment = grant(principal, "SELECT")
    assignment["privileges"][0].update(inherited_from_name=parent, inherited_from_type="SCHEMA")
    return assignment


def add_schema(m, name):
    cat, schema = name.split(".")
    m.schemas[cat].append(
        {
            "catalog_name": cat,
            "name": schema,
            "full_name": name,
            "schema_id": uid(1000 + len(m.tables)),
            "owner": "data-owner",
            "metastore_id": STORE,
        }
    )
    m.tables[name] = []


def test_schema_select_and_separate_execute_review_in_limited_operator_proposal(metadata):
    m = metadata
    limited_operator(m)
    m.direct[MODEL_GROUP, MODEL] = NotFound("private-error")
    m.responses[ACCOUNT_GROUPS] = {"totalResults": 0}
    for cat, principal, count in (("original", LEFT, 5), ("curated", RIGHT, 9)):
        for i in range(count):
            parent = f"{cat}.sales" if i == 0 else f"{cat}.area_{i}"
            if i:
                add_schema(m, parent)
            m.effective[principal, parent] = [grant(principal, "USE_SCHEMA", "SELECT")]
            size = 5 if i == 0 and principal == RIGHT else 4
            for j in range(len(m.tables[parent]), size):
                m.add_table(f"{parent}.item_{j}")
            for row in m.tables[parent]:
                m.effective[principal, row["full_name"]] = [inherited_select(principal, parent)]
    m.tables["curated.sales"][0]["table_type"] = "METRIC_VIEW"
    add_schema(m, "curated.calculations")
    m.effective[RIGHT, "curated.calculations"] = [grant(RIGHT, "USE_SCHEMA", "EXECUTE")]
    profile, report = m.build()
    assert [len(r["tables"]) for r in profile["readers"]] == [20, 37]
    assert "curated.sales.orders" in profile["readers"][1]["tables"]
    assert "calculations" not in json.dumps([profile, report])
    assert report["schemaGrants"] == {"select": 14, "execute": 1, "objectsInSelectSchemas": 57}
    assert report["administratorReviewRequired"] and report["futureObjectReviewRequired"]
    assert report["runtimeCheckRequired"] and report["state"] == "needs_setup"
    assert report["modelGroupMissing"] and not report["modelGroupExecute"]
    assert any("future tables" in message for message in report["warnings"])
    assert any("administrator review" in message and "side effects" in message for message in report["warnings"])
    assert all(method == "GET" for method, _, _ in m.calls)


@pytest.mark.parametrize(
    "patch",
    [
        {"inherited_from_name": "original.other"},
        {"inherited_from_name": "curated.sales"},
        {"inherited_from_name": "original"},
        {"inherited_from_type": "CATALOG"},
        {"inherited_from_type": None},
        {"inherited_from_name": None},
        {"privilege": "MODIFY"},
        {"privilege": "MANAGE"},
        {"privilege": "EXECUTE"},
    ],
)
def test_only_exact_parent_select_inheritance_can_count(metadata, patch):
    metadata.effective[LEFT, "original.sales"] = [grant(LEFT, "SELECT", "USE_SCHEMA")]
    assignment = inherited_select(LEFT, "original.sales")
    assignment["privileges"][0].update(patch)
    metadata.effective[LEFT, "original.sales.unassigned"] = [assignment]
    refuses(metadata)


def test_direct_and_inherited_select_can_coexist_in_one_schema(metadata):
    metadata.effective[LEFT, "original.sales"] = [grant(LEFT, "SELECT", "USE_SCHEMA")]
    metadata.effective[LEFT, "original.sales.unassigned"] = [inherited_select(LEFT, "original.sales")]
    profile, report = metadata.build()
    assert profile["readers"][0]["tables"] == ["original.sales.items", "original.sales.unassigned"]
    assert report["schemaGrants"] == {"select": 1, "execute": 0, "objectsInSelectSchemas": 2}
    metadata.effective[LEFT, "original.sales.items"] = [grant(LEFT, "SELECT", "MODIFY")]
    refuses(metadata)


@pytest.mark.parametrize(
    "principal,rights",
    [
        (RIGHT, ["EXECUTE"]),
        (RIGHT, ["SELECT"]),
        (RIGHT, ["USE_SCHEMA", "SELECT", "EXECUTE"]),
        (RIGHT, ["USE_SCHEMA", "EXECUTE", "MANAGE"]),
        (RIGHT, ["USE_SCHEMA", "EXECUTE", "MODIFY"]),
        (LEFT, ["USE_SCHEMA", "EXECUTE"]),
        (LEFT, ["USE_SCHEMA", "SELECT"]),
    ],
)
def test_schema_exception_never_allows_other_or_cross_side_rights(metadata, principal, rights):
    add_schema(metadata, "curated.calculations")
    metadata.effective[principal, "curated.calculations"] = [grant(principal, *rights)]
    refuses(metadata)


def test_schema_execute_requires_no_visible_tables_and_never_satisfies_model_access(metadata):
    add_schema(metadata, "curated.calculations")
    metadata.effective[RIGHT, "curated.calculations"] = [grant(RIGHT, "USE_SCHEMA", "EXECUTE")]
    profile, report = metadata.build()
    assert profile["readers"][1]["tables"] == ["curated.sales.orders"]
    assert report["schemaGrants"]["execute"] == 1 and report["administratorReviewRequired"]
    assert report["modelOptIn"] == "required"
    metadata.effective[RIGHT, MODEL] = [grant(RIGHT, "EXECUTE")]
    refuses(metadata)
    del metadata.effective[RIGHT, MODEL]
    metadata.add_table("curated.calculations.unassigned", "VIEW")
    refuses(metadata)
