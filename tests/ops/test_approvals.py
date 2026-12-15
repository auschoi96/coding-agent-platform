"""PR-2b-1's approval checks (ops/cap_kit_ops/approvals.py), over dev's real history shapes (fixtures/approvals-history.json)."""
import json
import subprocess
from datetime import datetime, timedelta, timezone

import pytest

from conftest import OPS_FIXTURES, REPO

SHAPES = json.loads((OPS_FIXTURES / "approvals-history.json").read_text())
PINNED = "PINNED"
NOW = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)
ADMIN = {"id": "111", "userName": "admin@example.invalid", "active": True}
MEMBERS = [{"value": "111", "$ref": "Users/111", "display": "admin@example.invalid"}]
EXPECTED = {"change_id": "c-1", "env": "prod", "base_release": "a" * 64, "base_inputs": "b" * 64, "tree_release": "c" * 64,
            "tree_inputs": "d" * 64, "envelope_sha256": "e" * 64}
GOOD_PROPERTIES = {"delta.appendOnly": "true", "delta.enableRowTracking": "true", "delta.logRetentionDuration": "interval 3650 days",
                   "delta.autoOptimize.autoCompact": "false", "io.unitycatalog.tableId": PINNED}


@pytest.fixture(scope="module")
def approvals(kit):
    import cap_kit_ops.approvals as approvals

    return approvals


def at(hours_ago: float) -> str:
    return (NOW - timedelta(hours=hours_ago)).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def commit(version: int, shape: dict, user_id: str = "111", user_name: str = "admin@example.invalid", hours_ago: float = 1) -> dict:
    return {**shape, "version": str(version), "timestamp": at(hours_ago), "userId": user_id, "userName": user_name}


def history(*later: dict) -> list[dict]:
    """The creation, then each of `later` as the next version."""
    return [commit(0, SHAPES["creation"], "900", "cap-ci-app-id", 48)] + [commit(v, e) if "version" not in e else e
                                                                          for v, e in enumerate(later, 1)]


def write() -> dict:
    return SHAPES["allowed"][0]


def row(version: int = 1, **changed) -> dict:
    return {**EXPECTED, "row_commit_version": str(version), **changed}


# ---- the table ----

@pytest.mark.parametrize("value, days", [("interval 3650 days", 3650), ("interval 87600 hours", 3650), ("3650 days", 3650),
                                         ("INTERVAL 1 DAY", 1), ("interval 522 weeks", 3654), (" interval 3650 days ", 3650),
                                         ("interval 3650 days 1 hour", None), ("forever", None), ("", None), (None, None),
                                         ("interval -1 days", None), ("interval 3650 months", None)])
def test_retention_reads_the_forms_delta_writes(approvals, value, days):
    assert approvals.retention_days(value) == days


def test_the_pinned_table_with_its_properties_passes(approvals):
    assert approvals.table_problems(PINNED, GOOD_PROPERTIES, PINNED) == []
    assert approvals.table_problems(PINNED, {**GOOD_PROPERTIES, "delta.logRetentionDuration": "interval 87600 hours"}, PINNED) == []


@pytest.mark.parametrize("table_id, changed, says", [
    ("OTHER", {}, "dropped and made again"),
    (PINNED, {"io.unitycatalog.tableId": "OTHER"}, "Delta log names table OTHER"),
    (PINNED, {"delta.appendOnly": "false"}, "delta.appendOnly = 'false'"),
    (PINNED, {"delta.appendOnly": None}, "delta.appendOnly = None"),
    (PINNED, {"delta.enableRowTracking": None}, "delta.enableRowTracking = None"),
    (PINNED, {"delta.autoOptimize.autoCompact": None}, "delta.autoOptimize.autoCompact = None"),
    (PINNED, {"delta.autoOptimize.autoCompact": "true"}, "delta.autoOptimize.autoCompact = 'true'"),
    (PINNED, {"delta.autoOptimize.autoCompact": "auto"}, "delta.autoOptimize.autoCompact = 'auto'"),
    (PINNED, {"delta.rowTrackingSuspended": "true"}, "delta.rowTrackingSuspended set"),
    (PINNED, {"delta.rowTrackingSuspended": "false"}, "delta.rowTrackingSuspended set"),
    (PINNED, {"delta.logRetentionDuration": None}, "delta.logRetentionDuration = None"),
    (PINNED, {"delta.logRetentionDuration": "interval 30 days"}, "not at least 'interval 3650 days'"),
    (PINNED, {"delta.logRetentionDuration": "interval 3649 days"}, "not at least"),
    (PINNED, {"delta.logRetentionDuration": "interval 10 years"}, "not at least"),
])
def test_a_table_that_cant_vouch_is_refused(approvals, table_id, changed, says):
    properties = {k: v for k, v in {**GOOD_PROPERTIES, **changed}.items() if v is not None}
    found = approvals.table_problems(table_id, properties, PINNED)
    assert len(found) == 1 and says in found[0], found


# ---- the history ----

def test_devs_real_appends_and_maintenance_pass(approvals):
    assert approvals.history_problems(history(*SHAPES["allowed"], *SHAPES["allowed"]), PINNED) == []


def test_the_creation_alone_passes_whatever_its_operation(approvals):
    assert approvals.history_problems(history(), PINNED) == []
    assert approvals.history_problems([commit(0, {"operation": "CREATE TABLE", "operationParameters": "{}"})], PINNED) == []


@pytest.mark.parametrize("shape", SHAPES["refused"], ids=lambda s: s["operation"])
def test_devs_own_provider_updates_are_refused_after_the_creation(approvals, shape):
    found = approvals.history_problems(history(write(), shape), PINNED)
    assert len(found) == 1 and f"version 2 is {shape['operation']!r}" in found[0], found


@pytest.mark.parametrize("operation, params", [
    ("RESTORE", {"version": "1", "timestamp": None}),
    ("CLONE", {"source": "x", "sourceVersion": "1", "isShallow": "false"}),
    ("DELETE", {"predicate": "[]"}),
    ("UPDATE", {"predicate": "[]"}),
    ("MERGE", {"predicate": "[]"}),
    ("TRUNCATE", {}),
    ("CREATE OR REPLACE TABLE", json.loads(SHAPES["creation"]["operationParameters"])),
    ("CREATE OR REPLACE TABLE AS SELECT", {}),
    ("UPGRADE PROTOCOL", {"newProtocol": "{}"}),
    ("VACUUM START", {"retentionCheckEnabled": "true", "defaultRetentionMillis": "604800000", "specifiedRetentionMillis": "0"}),
    ("VACUUM START", {"retentionCheckEnabled": "false"}),
    ("VACUUM END", {"status": "COMPLETED", "more": "x"}),
    ("CLUSTER BY", {"newClusteringColumns": "x"}),
    ("WRITE", {"mode": "Overwrite", "partitionBy": "[]"}),
    ("WRITE", {"partitionBy": "[]"}),
    ("OPTIMIZE", {"predicate": "[]", "auto": "true", "clusterBy": "[]", "zOrderBy": "[]"}),
    ("OPTIMIZE", {"predicate": "[]", "auto": "true", "clusterBy": "[]", "zOrderBy": "[]", "batchId": "0", "new": "x"}),
    ("COMPUTE STATS", {"predicate": "[]"}),
    ("SET TBLPROPERTIES", {"properties": json.dumps({"delta.workloadBasedColumns.deltaFileStatistics": "x", "delta.appendOnly": "false"})}),
    ("SET TBLPROPERTIES", {"properties": json.dumps({"delta.logRetentionDuration": "interval 1 days"})}),
    ("SET TBLPROPERTIES", {"properties": "not json"}),
    ("SET TBLPROPERTIES", {"properties": json.dumps({"delta.workloadBasedColumns.deltaFileStatistics": "x"}), "more": "y"}),
    ("UNSET TBLPROPERTIES", {"properties": "[]"}),
])
def test_anything_else_after_the_creation_is_refused(approvals, operation, params):
    found = approvals.history_problems(history(write(), {"operation": operation, "operationParameters": json.dumps(params)}), PINNED)
    assert len(found) == 1 and f"version 2 is {operation!r}" in found[0], found


def test_unreadable_parameters_are_refused(approvals):
    found = approvals.history_problems(history({"operation": "WRITE", "operationParameters": "{not json"}), PINNED)
    assert len(found) == 1 and "version 1 is 'WRITE'" in found[0], found


def test_a_history_that_doesnt_start_at_0_names_the_retention(approvals):
    found = approvals.history_problems(history(write(), write())[1:], PINNED)
    assert found == [found[0]] and "starts at version 1" in found[0] and "delta.logRetentionDuration" in found[0]


@pytest.mark.parametrize("versions, says", [([0, 2], "skips or repeats"), ([0, 1, 1], "skips or repeats"), ([], "no history")])
def test_a_history_with_gaps_is_refused(approvals, versions, says):
    entries = [commit(v, write() if v else SHAPES["creation"]) for v in versions]
    found = approvals.history_problems(entries, PINNED)
    assert len(found) == 1 and says in found[0], found


def test_a_version_without_a_number_is_refused(approvals):
    assert "without a readable version" in approvals.history_problems([{"operation": "WRITE"}], PINNED)[0]


def test_a_creation_of_another_table_is_refused(approvals):
    created = json.loads(SHAPES["creation"]["operationParameters"])
    created["properties"] = json.dumps({**json.loads(created["properties"]), "io.unitycatalog.tableId": "OTHER"})
    found = approvals.history_problems([commit(0, {"operation": "CREATE OR REPLACE TABLE",
                                                   "operationParameters": json.dumps(created)})], PINNED)
    assert len(found) == 1 and "created table OTHER" in found[0]


# ---- the approval ----

def test_an_approval_by_a_direct_member_counts(approvals):
    found, why = approvals.approval([row()], EXPECTED, history(write()), {"111": ADMIN}, MEMBERS, NOW)
    assert why == [] and found["approver"] == "admin@example.invalid" and found["version"] == 1
    assert found["expires_at"] == (NOW - timedelta(hours=1) + timedelta(hours=24)).isoformat()


@pytest.mark.parametrize("key", ["change_id", "env", "base_release", "base_inputs", "tree_release", "tree_inputs", "envelope_sha256"])
def test_an_approval_of_another_plan_doesnt_count(approvals, key):
    found, why = approvals.approval([row(**{key: "other"})], EXPECTED, history(write()), {"111": ADMIN}, MEMBERS, NOW)
    assert found is None and len(why) == 1 and f"differs in {key}" in why[0], why


def test_no_approval_says_so(approvals):
    found, why = approvals.approval([], EXPECTED, history(), {}, MEMBERS, NOW)
    assert found is None and why == ["no approval of c-1 for prod in cap_obs.change_approvals_v1"]


@pytest.mark.parametrize("users, members, hours_ago, says", [
    ({"111": None}, MEMBERS, 1, "isn't a person (SCIM Users)"),
    ({}, MEMBERS, 1, "isn't a person (SCIM Users)"),
    ({"111": {**ADMIN, "userName": "else@example.invalid"}}, MEMBERS, 1, "SCIM user 111 is else@example.invalid"),
    ({"111": {**ADMIN, "active": False}}, MEMBERS, 1, "is deactivated"),
    ({"111": ADMIN}, [], 1, "isn't a direct member"),
    ({"111": ADMIN}, [{"value": "111", "$ref": "Groups/111"}], 1, "isn't a direct member"),
    ({"111": ADMIN}, [{"value": "111", "$ref": "ServicePrincipals/111"}], 1, "isn't a direct member"),
    ({"111": ADMIN}, [{"value": "111"}], 1, "isn't a direct member"),
    ({"111": ADMIN}, [{"value": "222", "$ref": "Users/222"}], 1, "isn't a direct member"),
    ({"111": ADMIN}, MEMBERS, 24 + 1 / 3600, "expired after 24 h"),
    ({"111": ADMIN}, MEMBERS, -0.1, "after now"),
])
def test_an_approval_that_cant_count_says_why(approvals, users, members, hours_ago, says):
    entries = history(commit(1, write(), hours_ago=hours_ago))
    found, why = approvals.approval([row()], EXPECTED, entries, users, members, NOW)
    assert found is None and len(why) == 1 and says in why[0], why


def test_the_edges_of_the_window_count(approvals):
    for hours_ago in (24, 0, -300 / 3600):  # 5 min of clock skew, the stated bound
        entries = history(commit(1, write(), hours_ago=hours_ago))
        assert approvals.approval([row()], EXPECTED, entries, {"111": ADMIN}, MEMBERS, NOW)[1] == [], hours_ago


def test_a_service_principal_author_is_refused_even_as_a_member(approvals):
    entries = history(commit(1, write(), user_id="900", user_name="cap-ci-app-id"))
    sp_member = [{"value": "900", "$ref": "Users/900"}]
    found, why = approvals.approval([row()], EXPECTED, entries, {"900": None}, sp_member, NOW)
    assert found is None and "can't approve" in why[0]


@pytest.mark.parametrize("version, says", [(None, "no row commit version"), ("x", "no row commit version"), ("7", "isn't in"),
                                           ("2", "a 'OPTIMIZE', not the append")])
def test_a_row_whose_commit_cant_name_its_author_is_refused(approvals, version, says):
    entries = history(write(), SHAPES["allowed"][1])
    found, why = approvals.approval([row(row_commit_version=version)], EXPECTED, entries, {"111": ADMIN}, MEMBERS, NOW)
    assert found is None and len(why) == 1 and says in why[0], why


def test_the_newest_good_approval_counts_and_a_bad_newer_one_doesnt_block_it(approvals):
    entries = history(commit(1, write(), hours_ago=2), commit(2, write(), user_id="333", user_name="other@example.invalid"))
    users = {"111": ADMIN, "333": {"id": "333", "userName": "other@example.invalid"}}
    found, why = approvals.approval([row(1), row(2)], EXPECTED, entries, users, MEMBERS, NOW)
    assert found["version"] == 1 and why == []
    found, why = approvals.approval([row(2)], EXPECTED, entries, users, MEMBERS, NOW)
    assert found is None and "other@example.invalid, who isn't a direct member" in why[0]


# ---- cap-ci's reads ----

class Api:
    """api_client.do, answering by method and path from a table; every call recorded."""

    def __init__(self, answers):
        self.answers, self.calls = answers, []

    def do(self, method, path, query=None, body=None):
        self.calls.append((method, path, body))
        answer = self.answers[(method, path)]
        if isinstance(answer, list):
            answer = answer.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


class Client:
    def __init__(self, answers):
        self.api_client = Api(answers)


def statement(columns, rows, state="SUCCEEDED", next_chunk=None, sid="s1"):
    return {"statement_id": sid, "status": {"state": state}, "manifest": {"schema": {"columns": [{"name": c} for c in columns]}},
            "result": {"data_array": rows, **({"next_chunk_index": next_chunk} if next_chunk is not None else {})}}


def test_sql_waits_reads_every_chunk_and_names_columns(approvals):
    client = Client({("POST", "/api/2.0/sql/statements"): statement(["a"], [], state="RUNNING"),
                     ("GET", "/api/2.0/sql/statements/s1"): statement(["a", "b"], [["1", "2"]], next_chunk=1),
                     ("GET", "/api/2.0/sql/statements/s1/result/chunks/1"): {"data_array": [["3", "4"]]}})
    rows = approvals.sql(client, "w", "SELECT 1", {"x": "y"}, sleep=lambda s: None)
    assert rows == [{"a": "1", "b": "2"}, {"a": "3", "b": "4"}]
    body = client.api_client.calls[0][2]
    assert body["parameters"] == [{"name": "x", "value": "y", "type": "STRING"}] and body["warehouse_id"] == "w"


def test_sql_that_fails_names_the_state_only(approvals):
    reply = statement([], [], state="FAILED")
    reply["status"]["error"] = {"message": "secret text from the statement"}
    client = Client({("POST", "/api/2.0/sql/statements"): reply})
    with pytest.raises(RuntimeError) as error:
        approvals.sql(client, "w", "SELECT 1")
    assert str(error.value) == "a statement on warehouse w ended FAILED"


def test_sql_still_running_after_its_wait_is_cancelled(approvals):
    ticks = iter(range(0, 10000, 100))
    client = Client({("POST", "/api/2.0/sql/statements"): statement([], [], state="RUNNING"),
                     ("GET", "/api/2.0/sql/statements/s1"): statement([], [], state="RUNNING"),
                     ("POST", "/api/2.0/sql/statements/s1/cancel"): {}})
    with pytest.raises(RuntimeError, match="ended RUNNING"):
        approvals.sql(client, "w", "SELECT 1", clock=lambda: next(ticks), sleep=lambda s: None)
    assert client.api_client.calls[-1][:2] == ("POST", "/api/2.0/sql/statements/s1/cancel")


@pytest.mark.parametrize("catalog", ["", "a.b", "a`b", "a b", "a;DROP"])
def test_a_catalog_that_isnt_plain_is_never_rendered(approvals, catalog):
    with pytest.raises(ValueError):
        approvals.table_name(catalog)


def test_read_user_turns_not_found_into_none(approvals):
    from databricks.sdk.errors import NotFound

    client = Client({("GET", "/api/2.0/preview/scim/v2/Users/900"): NotFound("User with id 900 not found"),
                     ("GET", "/api/2.0/preview/scim/v2/Users/111"): ADMIN})
    assert approvals.read_user(client, "900") is None and approvals.read_user(client, "111") == ADMIN
    assert approvals.read_user(client, "../Groups/1") is None and len(client.api_client.calls) == 2


def test_read_members_reads_the_recorded_id_through_the_account_proxy(approvals):
    client = Client({("GET", "/api/2.0/account/scim/v2/Groups/42"): {"members": MEMBERS}})
    assert approvals.read_members(client, "42") == MEMBERS
    with pytest.raises(ValueError):
        approvals.read_members(client, "cap-approvers-1-prod")


def check_client(rows, entries, members=MEMBERS, properties=GOOD_PROPERTIES):
    detail = statement(["properties"], [[json.dumps(properties)]], sid="d")
    columns = sorted({k for e in entries for k in e})
    hist = statement(columns, [[e.get(c) for c in columns] for e in entries], sid="h")
    found = statement([*EXPECTED, "row_commit_version"], [list(r.values()) for r in rows], sid="r")
    return Client({("GET", "/api/2.1/unity-catalog/tables/cat.cap_obs.change_approvals_v1"): {"table_id": PINNED},
                   ("POST", "/api/2.0/sql/statements"): [detail, hist, found],
                   ("GET", "/api/2.0/preview/scim/v2/Users/111"): ADMIN,
                   ("GET", "/api/2.0/account/scim/v2/Groups/42"): {"members": members}})


def test_check_reads_as_cap_ci_and_finds_the_approval(approvals):
    client = check_client([row()], history(write()))
    found, why = approvals.check(client, "w", "cat", PINNED, "42", EXPECTED, now=NOW)
    assert why == [] and found["approver"] == "admin@example.invalid"
    statements = [c[2]["statement"] for c in client.api_client.calls if c[0] == "POST"]
    assert statements[:2] == ["DESCRIBE DETAIL `cat`.cap_obs.change_approvals_v1", "DESCRIBE HISTORY `cat`.cap_obs.change_approvals_v1"]
    assert "VERSION AS OF 1 WHERE change_id = :change_id AND env = :env" in statements[2] and "c-1" not in statements[2]


def test_check_stops_at_the_table_before_reading_rows(approvals):
    client = check_client([row()], history(write(), SHAPES["refused"][1]))
    found, why = approvals.check(client, "w", "cat", PINNED, "42", EXPECTED, now=NOW)
    assert found is None and "version 2 is 'SET TBLPROPERTIES'" in why[0]
    assert sum(1 for c in client.api_client.calls if c[0] == "POST") == 2


def test_check_without_rows_reads_no_members(approvals):
    client = check_client([], history())
    found, why = approvals.check(client, "w", "cat", PINNED, "42", EXPECTED, now=NOW)
    assert found is None and "no approval" in why[0]
    assert not any("Groups" in c[1] for c in client.api_client.calls)


def test_of_two_good_approvals_the_newest_counts(approvals):
    entries = history(commit(1, write(), hours_ago=3), commit(2, write(), hours_ago=2))
    found, why = approvals.approval([row(1), row(2)], EXPECTED, entries, {"111": ADMIN}, MEMBERS, NOW)
    assert found["version"] == 2 and why == []


def test_a_commit_time_without_a_zone_is_unreadable_never_utc(approvals):
    entries = history(write())
    entries[1]["timestamp"] = "2026-12-01T11:00:00"
    found, why = approvals.approval([row()], EXPECTED, entries, {"111": ADMIN}, MEMBERS, NOW)
    assert found is None and "can't be read" in why[0]
    assert approvals.instant("2026-11-28T05:12:12.000Z") == datetime(2026, 11, 28, 5, 12, 12, tzinfo=timezone.utc)  # dev's form


def test_a_row_whose_commit_isnt_an_append_is_refused_even_without_the_history_check(approvals):
    overwrite = {"operation": "WRITE", "operationParameters": json.dumps({"mode": "Overwrite"})}
    found, why = approvals.approval([row()], EXPECTED, history(overwrite), {"111": ADMIN}, MEMBERS, NOW)
    assert found is None and "not the append" in why[0]


def test_a_table_swapped_in_between_the_reads_is_refused(approvals):
    client = check_client([row()], history(write()))
    client.api_client.answers[("GET", "/api/2.1/unity-catalog/tables/cat.cap_obs.change_approvals_v1")] = [
        {"table_id": PINNED}, {"table_id": "OTHER"}]
    found, why = approvals.check(client, "w", "cat", PINNED, "42", EXPECTED, now=NOW)
    assert found is None and why == ["cap_obs.change_approvals_v1 changed while it was read: check it, then run again"]


# ---- terraform-workspace.yml's guard on the PR plan (PR-2b-1b, the owner) ----

def guard_filter() -> str:
    import re
    import yaml

    workflow = yaml.safe_load((REPO / ".github/workflows/terraform-workspace.yml").read_text())
    [run] = [s["run"] for s in workflow["jobs"]["dev"]["steps"] if s.get("name") == "Guard the approvals table (create-only)"]
    return re.search(r"^filter='([^']+)'$", run, re.M)[1]


@pytest.mark.parametrize("changes, refused", [
    ([{"address": "databricks_sql_table.change_approvals", "change": {"actions": ["create"]}}], False),
    ([{"address": "databricks_sql_table.change_approvals", "change": {"actions": ["no-op"]}}], False),
    ([{"address": "databricks_sql_table.change_approvals", "change": {"actions": ["read"]}}], False),
    ([{"address": "databricks_sql_table.change_approvals", "change": {"actions": ["update"]}}], True),
    ([{"address": "databricks_sql_table.change_approvals", "change": {"actions": ["delete"]}}], True),
    ([{"address": "databricks_sql_table.change_approvals", "change": {"actions": ["delete", "create"]}}], True),
    ([{"address": "databricks_sql_table.change_approvals", "change": {"actions": ["create", "delete"]}}], True),
    ([{"address": "databricks_sql_table.change_approvals", "change": {"actions": ["forget"]}}], True),
    ([{"address": "databricks_sql_table.harbor_trials", "change": {"actions": ["update"]}}], False),
    ([{"address": "databricks_grant.change_approvals", "change": {"actions": ["update"]}}], False),
    (None, False),
])
def test_the_pr_plan_guard_refuses_anything_but_a_create_on_the_approvals_table(tmp_path, changes, refused):
    plan = tmp_path / "plan.json"
    plan.write_text(json.dumps({"format_version": "1.2", **({"resource_changes": changes} if changes is not None else {})}))
    out = subprocess.run(["jq", "-c", guard_filter(), str(plan)], capture_output=True, text=True, check=True).stdout.strip()
    found = json.loads(out)
    assert bool(found) == refused, found
    if refused:
        assert found == [{"address": "databricks_sql_table.change_approvals", "actions": changes[0]["change"]["actions"]}]


# ---- EXTERNAL_USE_SCHEMA on cap_obs (PR-2b-3a-2) ----

class Pages:
    """cap_obs's effective permissions, a page per call by page_token; every query recorded."""

    def __init__(self, pages, endless=False):
        self.pages, self.endless, self.queries = pages, endless, []

    def do(self, method, path, query=None, body=None):
        assert (method, path) == ("GET", "/api/2.1/unity-catalog/effective-permissions/schema/cat.cap_obs")
        self.queries.append(dict(query))
        i = int(query.get("page_token") or 0)
        more = self.endless or i + 1 < len(self.pages)
        return {"privilege_assignments": self.pages[min(i, len(self.pages) - 1)], **({"next_page_token": str(i + 1)} if more else {})}


def held(principal, *privileges, inherited=False):
    return {"principal": principal, "privileges": [
        {"privilege": p, **({"inherited_from_type": "CATALOG", "inherited_from_name": "cat"} if inherited else {})} for p in privileges]}


def test_external_writers_are_read_from_every_page_by_name(approvals):
    from types import SimpleNamespace

    api = Pages([[held("admin@example.invalid", "ALL_PRIVILEGES", "MANAGE")], [],
                 [held("engine-sp", "USE_SCHEMA", "EXTERNAL_USE_SCHEMA", inherited=True), held("analysts", "EXTERNAL_USE_SCHEMA")]])
    assert approvals.external_writers(SimpleNamespace(api_client=api), "cat") == ["analysts", "engine-sp"]
    assert api.queries == [{"max_results": 0}, {"max_results": 0, "page_token": "1"}, {"max_results": 0, "page_token": "2"}]


def test_all_privileges_isnt_external_use(approvals):
    from types import SimpleNamespace

    api = Pages([[held("admin@example.invalid", "ALL_PRIVILEGES"), held("devs", "USE_SCHEMA", "SELECT", inherited=True)]])
    assert approvals.external_writers(SimpleNamespace(api_client=api), "cat") == []


def test_effective_permissions_that_never_end_are_refused(approvals, monkeypatch):
    from types import SimpleNamespace

    monkeypatch.setattr(approvals, "PAGES", 3)
    api = Pages([[]], endless=True)
    with pytest.raises(RuntimeError, match="named a next page after 3 pages"):
        approvals.external_writers(SimpleNamespace(api_client=api), "cat")
    assert len(api.queries) == 3


def test_a_catalog_that_isnt_plain_never_reaches_the_permissions_path(approvals):
    from types import SimpleNamespace

    with pytest.raises(ValueError, match="isn't a plain name"):
        approvals.external_writers(SimpleNamespace(api_client=Pages([[]])), "cat/../x")
