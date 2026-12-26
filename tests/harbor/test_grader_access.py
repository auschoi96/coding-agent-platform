"""Offline checks for the operator's key lease. All metadata is synthetic."""

import logging
from types import SimpleNamespace
from uuid import uuid4

import pytest
from databricks.sdk.errors import PermissionDenied
from databricks.sdk.service import catalog

from cap_harbor import grader_access as access, reader_policy as policy
from cap_harbor.reader_policy import ReaderError

EVAL, LEFT, RIGHT, TABLE_ID = (str(uuid4()) for _ in range(4))
NAME = "independent.checks.answers"
UC = "/api/2.1/unity-catalog/"
CAT, SCHEMA, TABLE = "catalog/independent", "schema/independent.checks", "table/" + NAME
SCOPE = {CAT: "USE_CATALOG", SCHEMA: "USE_SCHEMA", TABLE: "SELECT"}
PRIVATE = "synthetic-platform-error"


class Workspace:
    config = _cfg = SimpleNamespace(host="https://example.invalid", workspace_id="42", auth_type="runtime")

    def __init__(self):
        self.api_client = self
        self.tables = catalog.TablesAPI(self)
        self.clock = 100
        self.profile = dict(workspace_id="42", expires_at=500, protected=[NAME], grading={"table_id": TABLE_ID},
                            readers=[dict(application_id=app, tables=[f"{side}.data.example"])
                                     for app, side in ((LEFT, "first"), (RIGHT, "second"))])
        self.lease = dict(workspace="42", request=dict(catalog="Kit", run="9"), expires=400,
                          protected_grading=True, items=[{"app": LEFT}, {"app": RIGHT}])
        self.info = dict(full_name=NAME, table_id=TABLE_ID, table_type="MANAGED", data_source_format="DELTA",
                         columns=[dict(name=n, type_name=t, type_text=t.lower()) for n, t in
                                  (("question_id", "STRING"), ("unit", "STRING"), ("prec", "INT"), ("answer", "STRING"))])
        self.direct, self.inherited = set(), set()
        self.writes, self.journal = [], []
        self.after = lambda *args: None

    def persist(self):
        self.journal.append(policy.encode(self.lease))

    def acquire(self):
        access.acquire(self, self.profile, EVAL, self.lease, self.persist)

    def recover(self, runner=EVAL):
        self.lease = policy.decode(self.journal[-1])
        access.release(self, runner, self.lease, self.persist)

    def do(self, method, path, *, query=None, body=None, headers=None):
        if method == "GET" and path == UC + "tables/" + NAME:
            return self.info
        endpoint, target = path.removeprefix(UC).split("/", 1)
        if target not in SCOPE or endpoint not in {"permissions", "effective-permissions"}:
            pytest.fail("Unexpected target")
        if method == "GET" and query == {"principal": EVAL}:
            effective = endpoint == "effective-permissions"
            rows = self.direct | self.inherited if effective else self.direct
            values = [dict(privilege=p) if effective else p for key, p in rows if key == target]
            return dict(privilege_assignments=[dict(principal=EVAL, privileges=values)])
        if method != "PATCH" or endpoint != "permissions":
            pytest.fail("Unexpected operation")
        change, = body["changes"]
        action, = set(change) - {"principal"}
        kind = target.partition("/")[0]
        state = policy.decode(self.journal[-1])["grading"]["changes"][kind]
        if change != {"principal": EVAL, action: [SCOPE[target]]} or state != {"add": "adding", "remove": "removing"}[action]:
            pytest.fail("Unjournaled or overbroad mutation")
        self.writes.append((action, target))
        grant = (target, SCOPE[target])
        if (grant in self.direct) == (action == "add"):
            pytest.fail("Duplicate mutation")
        (self.direct.add if action == "add" else self.direct.remove)(grant)
        self.after(action, target)
        return {}


@pytest.fixture
def w(monkeypatch, caplog, capsys):
    workspace = Workspace()
    monkeypatch.setenv("DATABRICKS_RUNTIME_VERSION", "synthetic")
    monkeypatch.setattr(access, "time", SimpleNamespace(time=lambda: workspace.clock))
    caplog.set_level(logging.DEBUG)
    yield workspace
    assert capsys.readouterr() == ("", "") and not caplog.text
    records = b"".join(policy.encode(policy.decode(row)["grading"]) for row in workspace.journal)
    assert all(s.encode() not in records for s in (PRIVATE, LEFT, RIGHT, EVAL))


def test_unenrolled_is_a_noop():
    lease = {}
    access.acquire(None, {"protected": [NAME]}, None, lease, None)
    access.release(None, None, lease, None)
    assert lease == {}


@pytest.mark.parametrize("existing", [(), (CAT,), (SCHEMA, TABLE), tuple(SCOPE)])
def test_only_missing_privileges_and_only_once(w, existing):
    w.direct = {(CAT, "BROWSE")} | {(t, SCOPE[t]) for t in existing if t != SCHEMA}
    if SCHEMA in existing:
        w.inherited.add((SCHEMA, "USE_SCHEMA"))
    before = w.direct.copy()
    w.acquire()
    added = [t for t in SCOPE if t not in existing]
    assert w.writes == [("add", t) for t in added]
    assert w.lease["items"] == [{"app": LEFT}, {"app": RIGHT}]
    with pytest.raises(ReaderError):
        w.acquire()
    w.profile.clear()
    w.clock = 999
    w.recover()
    w.recover()
    assert w.direct == before
    assert w.lease["grading"]["changes"] == {t.partition("/")[0]: "released" for t in added}
    assert w.writes == [("add", t) for t in added] + [("remove", t) for t in reversed(added)]


@pytest.mark.parametrize("bad", [
    {"grading": None}, {"grading": {}}, {"grading": {"table_id": TABLE_ID, "sql": ""}},
    {"grading": {"table_id": "A" + TABLE_ID[1:]}}, {"grading": {"table_id": str(uuid4())}},
    {"protected": []}, {"protected": [NAME, NAME]}, {"protected": NAME},
    *({"protected": [name]} for name in ("system.s.t", "kit.s.t", "first.s.t", "second.s.t", "x.s.overflow.t", "x.s.t/")),
])
def test_only_single_explicit_isolated_key(w, bad):
    w.profile.update(bad)
    with pytest.raises(ReaderError):
        w.acquire()
    assert not w.writes and not w.journal


@pytest.mark.parametrize("bad", [
    dict(full_name="other.checks.answers"), dict(table_id=str(uuid4())), dict(table_type="VIEW"),
    dict(data_source_format="PARQUET"), dict(deleted_at=123), dict(row_filter={"function_name": "f"}),
    dict(columns=[]), dict(browse_only=True), dict(view_definition="invalid"),
])
def test_rejects_replacement_or_unsafe_metadata_before_usage(w, bad):
    w.info.update(bad)
    with pytest.raises(ReaderError):
        w.acquire()
    assert not w.writes


@pytest.mark.parametrize("bad", ["extra", "missing", "duplicate", "wrong_name", "wrong_type", "mask", "type_text"])
def test_requires_exact_schema(w, bad):
    cols = w.info["columns"]
    if bad == "extra":
        cols.append(cols[1])
    elif bad == "missing":
        cols.pop()
    elif bad == "duplicate":
        cols[-1] = cols[0]
    else:
        cols[2].update({"wrong_name": dict(name="precision"), "wrong_type": dict(type_name="LONG"),
                        "mask": dict(mask={"function_name": "f"}), "type_text": dict(type_text="bigint")}[bad])
    with pytest.raises(ReaderError):
        w.acquire()
    assert not w.writes


def test_refuses_to_unlock_broader_access(w):
    w.inherited.add((SCHEMA, "SELECT"))
    with pytest.raises(ReaderError, match="isolation"):
        w.acquire()
    assert not w.writes


@pytest.mark.parametrize("hazard", ["runner", "temporary", "duplicate", "missing", "unmarked", "closing", "expired", "workspace", "local"])
def test_only_inside_matching_live_lease(w, hazard, monkeypatch):
    if hazard == "runner":
        w.profile["readers"][0]["application_id"] = EVAL
    elif hazard == "temporary":
        del w.profile["readers"][1]["application_id"]
        w.profile["readers"][1]["temporary_group_id"] = "51"
        w.lease["items"][1]["app"] = EVAL
    elif hazard == "duplicate":
        w.lease["items"][1]["app"] = LEFT
    elif hazard == "missing":
        w.lease["items"].pop()
    elif hazard == "unmarked":
        del w.lease["protected_grading"]
    elif hazard == "closing":
        w.lease["closing"] = True
    elif hazard == "expired":
        w.clock = w.lease["expires"]
    elif hazard == "workspace":
        w.lease["workspace"] = "43"
    else:
        monkeypatch.delenv("DATABRICKS_RUNTIME_VERSION")
    with pytest.raises(ReaderError):
        w.acquire()
    assert not w.writes and not w.journal


@pytest.mark.parametrize("action", ["adding", "removing"])
def test_failed_write_ahead_never_sends_or_strands_an_unsent_change(w, action, monkeypatch):
    save = w.persist

    def interrupted():
        if w.lease["grading"]["changes"].get("schema") == action:
            raise OSError(PRIVATE)
        save()

    monkeypatch.setattr(w, "persist", interrupted)
    if action == "adding":
        with pytest.raises(ReaderError):
            w.acquire()
        assert w.writes == [("add", CAT)]
    else:
        w.acquire()
        with pytest.raises(ReaderError, match="cleanup"):
            w.recover()
        assert w.direct == {(SCHEMA, "USE_SCHEMA")}
    monkeypatch.setattr(w, "persist", save)
    w.recover()
    assert not w.direct


def test_persisted_ack_survives_failed_grant_readback(w, monkeypatch):
    original = w.do

    def interrupted(method, path, **kwargs):
        if method == "GET" and path.endswith(TABLE) and (TABLE, "SELECT") in w.direct:
            raise TimeoutError(PRIVATE)
        return original(method, path, **kwargs)

    monkeypatch.setattr(w, "do", interrupted)
    with pytest.raises(ReaderError):
        w.acquire()
    assert w.direct == set(SCOPE.items())
    monkeypatch.setattr(w, "do", original)
    w.recover()
    assert not w.direct


def test_admin_grant_after_preflight_is_never_owned(w):
    def independent_grant(action, target):
        if action == "add" and target == CAT:
            w.direct.add((SCHEMA, "USE_SCHEMA"))

    w.after = independent_grant
    with pytest.raises(ReaderError):
        w.acquire()
    w.recover()
    assert w.direct == {(SCHEMA, "USE_SCHEMA")}
    assert w.writes == [("add", CAT), ("remove", CAT)]


def test_rejected_add_allows_clean_rollback(w, monkeypatch):
    original = w.do

    def deny(method, path, **kwargs):
        if method == "PATCH" and path.endswith(TABLE):
            raise PermissionDenied(PRIVATE)
        return original(method, path, **kwargs)

    monkeypatch.setattr(w, "do", deny)
    with pytest.raises(ReaderError, match="grader|access") as stopped:
        w.acquire()
    assert PRIVATE not in str(stopped.value) and stopped.value.__context__ is None
    w.recover()
    assert not w.direct


def test_unknown_add_never_authorizes_revoke(w):
    def lost(action, target):
        if action == "add" and target == TABLE:
            raise TimeoutError(PRIVATE)

    w.after = lost
    with pytest.raises(ReaderError, match="grader|access"):
        w.acquire()
    for _ in range(2):
        with pytest.raises(ReaderError, match="cleanup"):
            w.recover()
    assert w.direct == {(TABLE, "SELECT")} and ("remove", TABLE) not in w.writes


def test_missing_grant_after_ack_cannot_target_a_later_grant(w):
    def disappeared(action, target):
        if action == "add" and target == TABLE:
            w.direct.remove((TABLE, "SELECT"))

    w.after = disappeared
    with pytest.raises(ReaderError, match="grader|access"):
        w.acquire()
    w.direct.add((TABLE, "SELECT"))
    with pytest.raises(ReaderError, match="cleanup"):
        w.recover()
    assert w.direct == {(TABLE, "SELECT")}


@pytest.mark.parametrize("restored", [False, True])
def test_lost_revoke_never_replayed_and_other_removals_continue(w, restored):
    w.acquire()

    def lost(action, target):
        if target == TABLE:
            raise TimeoutError(PRIVATE)

    w.after = lost
    with pytest.raises(ReaderError, match="cleanup") as stopped:
        w.recover()
    assert stopped.value.__context__ is None
    assert not w.direct
    if restored:
        w.direct.add((TABLE, "SELECT"))
        with pytest.raises(ReaderError, match="cleanup"):
            w.recover()
        assert w.direct == {(TABLE, "SELECT")}
    else:
        w.recover()
    assert w.writes.count(("remove", TABLE)) == 1


def test_missing_direct_grant_cannot_be_reclaimed_after_failed_completion_save(w, monkeypatch):
    w.inherited.update({(CAT, "USE_CATALOG"), (SCHEMA, "USE_SCHEMA")})
    w.acquire()
    w.direct.clear()
    save = w.persist

    def interrupted():
        if w.lease["grading"]["changes"]["table"] == "released":
            raise OSError(PRIVATE)
        save()

    monkeypatch.setattr(w, "persist", interrupted)
    with pytest.raises(ReaderError, match="cleanup"):
        w.recover()
    monkeypatch.setattr(w, "persist", save)
    w.direct.add((TABLE, "SELECT"))
    with pytest.raises(ReaderError, match="cleanup"):
        w.recover()
    assert w.writes == [("add", TABLE)] and w.direct == {(TABLE, "SELECT")}


def test_metadata_replacement_and_runner_change_stop_cleanup(w):
    w.acquire()
    with pytest.raises(ReaderError, match="cleanup"):
        w.recover(runner=LEFT)
    w.info["table_id"] = str(uuid4())
    with pytest.raises(ReaderError, match="cleanup"):
        w.recover()
    assert w.direct == set(SCOPE.items())
    w.info.update(table_id=TABLE_ID, columns=[])
    w.recover()
    assert not w.direct


def test_table_changed_during_grants_stops_before_select(w):
    def replace(action, target):
        if target == SCHEMA:
            w.info["table_id"] = str(uuid4())

    w.after = replace
    with pytest.raises(ReaderError):
        w.acquire()
    assert ("add", TABLE) not in w.writes


def test_expiry_during_grants_stops_and_releases_owned_changes(w):
    def expire(*_):
        w.clock = w.lease["expires"]

    w.after = expire
    with pytest.raises(ReaderError, match="timeout"):
        w.acquire()
    w.recover()
    assert not w.direct and w.writes == [("add", CAT), ("remove", CAT)]
