"""Offline operator checks. Only the private recovery journal uses the filesystem."""

import re
from functools import partial
from types import SimpleNamespace as NS
from uuid import uuid4

import pytest
from databricks.sdk.errors import BadRequest, DeadlineExceeded, NotFound, PermissionDenied
from databricks.sdk.service import catalog as uc, iam, jobs, sql

from ops.reader_fixture import FixtureError, ReaderFixture

OWNER, WH = "owner@example.invalid", "b" * 16
EVAL, TRIAL = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
OTHER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
RW = uc.WorkspaceBindingBindingType.BINDING_TYPE_READ_WRITE


class Workspace:
    def __init__(self, journal):
        self.operator = partial(ReaderFixture, self, workspace_id="42", warehouse_id=WH, job_id=21,
                                expected_readers=(EVAL, TRIAL), journal=journal)
        self.get_workspace_id = lambda: 42
        self.user = iam.User(active=True, user_name=OWNER, groups=[iam.ComplexValue(display="admins")])
        self.current_user = NS(me=lambda: self.user)
        self.warehouses = NS(get=lambda id: sql.GetWarehouseResponse(id=id, name="cap-evals" if id == WH else "other"))
        wheel = jobs.PythonWheelTask("cap_kit_evals", "run", parameters=[
            "evals/harbor/cap_harbor/known_answer.py", "--volume", "/Volumes/example/cap_evals/harbor_runs",
            "--job-run-id={{job.run_id}}", "--sandbox-check={{job.parameters.sandbox_check}}",
            "--trial-secret", "example.cap_secrets.cap_trial_oauth", "--trial-client-id", TRIAL,
        ])
        task = jobs.Task("known_answer_check", python_wheel_task=wheel)
        self.job = jobs.Job(job_id=21, run_as_user_name=EVAL, settings=jobs.JobSettings(name="cap-known-answer", tasks=[task]))
        self.jobs = NS(get=lambda job_id: self.job if job_id == 21 else None)
        self.objects, self.rights, self.writes, self.selects = {}, set(), [], []
        self.auto_default, self.rows, self.next_page = True, {}, None
        self.bindings = [uc.WorkspaceBinding(42, RW)]
        self.workspace_bindings = NS(get_bindings=self.get_bindings)
        self.catalogs = NS(get=self.get, update=self.isolate, delete=self.delete)
        self.schemas = NS(get=self.get, create=self.schema, delete=self.delete)
        self.tables = NS(get=self.get, delete=lambda full_name: self.delete(full_name, force=False))
        self.grants = NS(get=self.permissions, update=self.change)
        self.statement_execution = NS(execute_statement=self.execute)

    def get(self, name):
        if name not in self.objects:
            raise NotFound(name)
        return self.objects[name]

    def isolate(self, name, *, isolation_mode):
        self.writes.append(name)
        assert isolation_mode == uc.CatalogIsolationMode.ISOLATED
        self.get(name).isolation_mode = isolation_mode
        return self.get(name)

    def get_bindings(self, securable_type, securable_name):
        assert securable_type == "catalog" and securable_name in self.objects
        return iter(self.bindings)

    def schema(self, name, catalog_name, *, comment):
        full = f"{catalog_name}.{name}"
        self.writes.append(full)
        assert name == "probe" and full not in self.objects and comment == self.get(catalog_name).comment
        self.objects[full] = uc.SchemaInfo(full_name=full, owner=OWNER, comment=comment, schema_id=str(uuid4()))
        return self.objects[full]

    def execute(self, statement, warehouse_id, *, parameters, wait_timeout, row_limit, on_wait_timeout):
        assert warehouse_id == WH and row_limit == 1 and wait_timeout == "50s"
        assert on_wait_timeout == sql.ExecuteStatementRequestOnWaitTimeout.CANCEL
        name = parameters[0].value.replace("`", "")
        quoted = ".".join(f"`{part}`" for part in name.split("."))
        assert parameters == [sql.StatementParameterListItem(name="target", value=quoted)]
        match = re.fullmatch(r"cap_readcheck_42_([0-9a-f]{32})_(a|b|key)(\.probe\.marker)?", name)
        assert match
        rows = 0
        if statement == "SELECT 1 FROM IDENTIFIER(:target) LIMIT 1":
            self.selects.append(name)
            assert isinstance(self.get(name), uc.TableInfo)
            rows = self.rows.get(name, 0)
        else:
            self.writes.append(name)
            ddl, _, marker = statement.partition(" COMMENT ")
            assert name not in self.objects and re.fullmatch(f"'cap-readcheck-[0-9a-f]{{32}}-{match[2]}'", marker)
            assert match[1] not in marker
            attrs = dict(owner=OWNER, created_by=OWNER, comment=marker[1:-1])
            if match[3]:
                assert ddl == "CREATE TABLE IDENTIFIER(:target) (probe INT) USING DELTA"
                assert self.get(name.removesuffix(".marker")).comment == attrs["comment"]
                self.objects[name] = uc.TableInfo(full_name=name, table_id=str(uuid4()), table_type=uc.TableType.MANAGED,
                                                  data_source_format=uc.DataSourceFormat.DELTA, **attrs)
            else:
                assert ddl == "CREATE CATALOG IDENTIFIER(:target)"
                self.objects[name] = uc.CatalogInfo(name=name, created_at=1, catalog_type=uc.CatalogType.MANAGED_CATALOG,
                                                    isolation_mode=uc.CatalogIsolationMode.OPEN, **attrs)
                if self.auto_default:
                    default = name + ".default"
                    self.objects[default] = uc.SchemaInfo(full_name=default, owner=OWNER, schema_id=str(uuid4()),
                                                          created_at=1, created_by=OWNER)
        return sql.StatementResponse(status=sql.StatementStatus(state=sql.StatementState.SUCCEEDED),
                                     manifest=sql.ResultManifest(total_row_count=rows))

    def permissions(self, kind, name, *, max_results):
        assert max_results == 0 and name in self.objects and kind == ("catalog", "schema", "table")[name.count(".")]
        return uc.GetPermissionsResponse(next_page_token=self.next_page, privilege_assignments=[
            uc.PrivilegeAssignment(principal=p, privileges=[r]) for target, p, r in self.rights if target == name
        ])

    def change(self, kind, name, *, changes):
        self.writes.append(name)
        for change in changes:
            assert isinstance(change, uc.PermissionsChange)
            for right in change.add or []:
                self.rights.add((name, change.principal, right))
            for right in change.remove or []:
                self.rights.remove((name, change.principal, right))
        return uc.UpdatePermissionsResponse(self.permissions(kind, name, max_results=0).privilege_assignments)

    def delete(self, name, *, force):
        self.writes.append(name)
        if force is not False or any(n == name for n, _, _ in self.rights):
            pytest.fail("Forced deletion or outstanding grants")
        if any(n.startswith(name + ".") for n in self.objects):
            raise BadRequest("not empty")
        del self.objects[name]


@pytest.fixture
def w(tmp_path):
    return Workspace(tmp_path / "run.json")


@pytest.mark.parametrize("auto_default", [False, True])
def test_exact_grants_then_restart_and_clean_twice(w, auto_default):
    w.auto_default = auto_default
    result = w.operator().prepare()
    assert re.fullmatch("[0-9a-f]{32}", result["fixture"])
    a, b, key = [f"cap_readcheck_42_{result['fixture']}_{s}" for s in ("a", "b", "key")]
    tables = [n + ".probe.marker" for n in (a, b, key)]
    assert result["table_ids"] == [w.get(n).table_id for n in tables]
    assert len(set(result["table_ids"])) == 3
    assert all(w.get(n).isolation_mode == uc.CatalogIsolationMode.ISOLATED for n in (a, b, key))
    assert w.rights == {
        (n + suffix, reader, right) for n, reader in ((a, EVAL), (b, TRIAL))
        for suffix, right in (("", uc.Privilege.USE_CATALOG), (".probe", uc.Privilege.USE_SCHEMA),
                              (".probe.marker", uc.Privilege.SELECT))
    }
    assert set(w.selects) == set(tables)
    w.writes.clear()
    w.selects.clear()
    assert w.operator().verify() == result
    assert set(w.selects) == set(tables) and not w.writes
    w.selects.clear()
    w.operator().cleanup()
    assert set(w.selects) == set(tables) and not w.objects and not w.rights
    w.writes.clear()
    w.operator().cleanup()
    assert not w.writes


@pytest.mark.parametrize("job_id, runner, trial", [
    (22, EVAL, TRIAL), (21, OTHER, TRIAL), (21, EVAL, OTHER), (21, TRIAL, EVAL),
])
def test_job_mismatch_stops_before_setup(w, job_id, runner, trial):
    w.job.job_id, w.job.run_as_user_name = job_id, runner
    w.job.settings.tasks[0].python_wheel_task.parameters[-1] = trial
    with pytest.raises(FixtureError):
        w.operator().prepare()
    assert not w.writes


@pytest.mark.parametrize("runner, error", [(EVAL, TimeoutError), (OTHER, FixtureError)])
def test_scoped_rechecks_the_runner_and_cleans_up_even_after_job_failure(w, runner, error):
    with pytest.raises(error):
        with w.operator().scoped() as witness:
            assert len(witness["table_ids"]) == 3 and w.rights
            w.job.run_as_user_name = runner
            raise TimeoutError("simulated Job timeout")
    assert not w.objects and not w.rights


def test_catalog_name_collision_is_never_adopted(w):
    w.catalogs.get = lambda name: uc.CatalogInfo(name=name, owner=OWNER)
    with pytest.raises(FixtureError):
        w.operator().prepare()
    assert not w.writes


@pytest.mark.parametrize("stage", ["catalog", "schema", "table", "table_api"])
def test_rejected_create_cleans_its_parents_and_survives_restart(w, stage):
    def reject(**kwargs):
        raise PermissionDenied("simulated refusal")

    def execute(statement, **kwargs):
        if statement.startswith("CREATE " + stage.split("_")[0].upper() + " "):
            if stage == "table_api":
                raise BadRequest("rejected before acceptance")
            return sql.StatementResponse(status=sql.StatementStatus(state=sql.StatementState.FAILED))
        return w.execute(statement, **kwargs)

    if stage == "schema":
        w.schemas.create = reject
    w.statement_execution.execute_statement = execute
    with pytest.raises((FixtureError, PermissionDenied, BadRequest)):
        w.operator().prepare()
    assert not w.objects and not w.rights
    w.writes.clear()
    w.operator().cleanup()
    assert not w.writes


def test_uncertain_create_without_a_reply_cannot_prove_absence(w):
    def missing(**kwargs):
        raise DeadlineExceeded("unknown completion")

    w.schemas.create = missing
    with pytest.raises(FixtureError, match="verify cleanup"):
        w.operator().prepare()
    w.writes.clear()
    with pytest.raises(FixtureError, match="verify cleanup"):
        w.operator().cleanup()
    assert not w.writes and w.objects and not w.rights


def test_lost_grant_reply_cleans_even_the_unacknowledged_grant(w):
    def lose_reply(*args, **kwargs):
        w.change(*args, **kwargs)
        w.grants.update = w.change
        raise DeadlineExceeded("simulated lost reply")

    w.grants.update = lose_reply
    with pytest.raises(DeadlineExceeded):
        w.operator().prepare()
    assert not w.objects and not w.rights
    w.operator().cleanup()


def lose_create_reply(w, kind, after_create=None):
    def execute(statement, **kwargs):
        response = w.execute(statement, **kwargs)
        if statement.startswith(f"CREATE {kind} "):
            w.statement_execution.execute_statement = w.execute
            if after_create:
                after_create(w.writes[-1])
            raise DeadlineExceeded("simulated lost CREATE reply")
        return response

    w.statement_execution.execute_statement = execute


def test_lost_table_reply_pins_first_id_before_inconclusive_row_check(w):
    lose_create_reply(w, "TABLE", lambda table: w.rows.update({table: None}))
    with pytest.raises(FixtureError):
        w.operator().prepare()
    table, = w.selects
    w.get(table).table_id = OTHER  # Identical name, owner and marker, different table.
    w.rows.clear()
    w.selects.clear()
    w.writes.clear()
    with pytest.raises(FixtureError):
        w.operator().cleanup()
    assert table in w.objects and table not in w.selects + w.writes


@pytest.mark.parametrize("auto_default", [False, True])
def test_lost_catalog_reply_is_cleaned_and_stays_clean_after_restart(w, auto_default):
    w.auto_default = auto_default
    lose_create_reply(w, "CATALOG")
    with pytest.raises(DeadlineExceeded):
        w.operator().prepare()
    assert not w.objects
    w.writes.clear()
    w.operator().cleanup()
    assert not w.writes


@pytest.mark.parametrize("created_at, created_by", [(None, OWNER), (2, OWNER), (1, OTHER)])
def test_lost_catalog_reply_leaves_unconfirmed_default_for_review(w, created_at, created_by):
    def change_default(parent):
        default = w.get(parent + ".default")
        default.created_at, default.created_by = created_at, created_by

    lose_create_reply(w, "CATALOG", change_default)
    with pytest.raises(FixtureError):
        w.operator().prepare()
    with pytest.raises(FixtureError):
        w.operator().cleanup()
    parent, = w.writes
    assert set(w.objects) == {parent, parent + ".default"}


def test_renamed_catalog_with_outstanding_grants_is_not_a_confirmed_deletion(w):
    parent = f"cap_readcheck_42_{w.operator().prepare()['fixture']}_a"
    for name in list(w.objects):
        if name.startswith(parent):
            moved = name.replace(parent, "renamed")
            obj = w.objects[moved] = w.objects.pop(name)
            setattr(obj, "name" if name == parent else "full_name", moved)
    w.rights = {(n.replace(parent, "renamed"), p, r) for n, p, r in w.rights}
    with pytest.raises(FixtureError):
        w.operator().cleanup()
    assert len(w.rights) == 3 and all(n.startswith("renamed") for n, _, _ in w.rights)
    assert not any(n.startswith("renamed") for n in w.writes + w.selects)


@pytest.mark.parametrize("suffix, field, replacement", [
    ("", "name", "other"), ("", "created_at", 2), (".probe", "schema_id", OTHER),
    (".probe.marker", "table_id", OTHER), (".probe.marker", "owner", "other@example.invalid"),
    (".probe.marker", "comment", "unrelated"), (".probe.marker", "full_name", "other.probe.marker"),
    (".default", "schema_id", OTHER),
])
def test_replaced_objects_are_neither_queried_nor_mutated(w, suffix, field, replacement):
    parent = f"cap_readcheck_42_{w.operator().prepare()['fixture']}_a"
    target = parent + suffix
    owned = set(w.objects) - {target}
    setattr(w.get(target), field, replacement)
    w.writes.clear()
    w.selects.clear()
    with pytest.raises(FixtureError):
        w.operator().verify()
    with pytest.raises(FixtureError):
        w.operator().cleanup()
    assert target in w.objects and set(w.writes) <= owned
    assert not any(n == target or n.startswith(target + ".") for n in w.writes + w.selects)


@pytest.mark.parametrize("drift", [
    pytest.param(lambda w, key: w.bindings.append(uc.WorkspaceBinding(43, RW)), id="another-workspace"),
    pytest.param(lambda w, key: setattr(w.bindings[0], "workspace_id", 43), id="wrong-workspace"),
    pytest.param(lambda w, key: setattr(w.get(key), "isolation_mode", uc.CatalogIsolationMode.OPEN), id="open"),
    pytest.param(lambda w, key: w.rows.update({key + ".probe.marker": 1}), id="nonempty"),
    pytest.param(lambda w, key: w.rows.update({key + ".probe.marker": None}), id="unknown-row-count"),
    pytest.param(lambda w, key: w.rights.clear(), id="missing-grants"),
    pytest.param(lambda w, key: setattr(w, "next_page", "more"), id="incomplete-grants"),
    pytest.param(lambda w, key: w.rights.add((key, EVAL, uc.Privilege.BROWSE)), id="key-visible"),
    pytest.param(lambda w, key: setattr(w.job, "run_as_user_name", OTHER), id="different-reader"),
])
def test_verification_rejects_drift_without_repair(w, drift):
    key = f"cap_readcheck_42_{w.operator().prepare()['fixture']}_key"
    drift(w, key)
    w.writes.clear()
    with pytest.raises(FixtureError):
        w.operator().verify()
    assert not w.writes


def test_cleanup_preserves_external_rows_and_does_not_revoke_a_recreated_grant(w):
    target = f"cap_readcheck_42_{w.operator().prepare()['fixture']}_a.probe.marker"
    w.rows[target] = 1
    with pytest.raises(FixtureError):
        w.operator().cleanup()
    assert target in w.objects and not w.rights
    # An external owner clears the row and independently grants the same privilege.
    del w.rows[target]
    grant = (target, EVAL, uc.Privilege.SELECT)
    w.rights.add(grant)
    with pytest.raises(FixtureError):
        w.operator().cleanup()
    assert target in w.objects and grant in w.rights


def test_rejected_catalog_revoke_still_revokes_child_rights_and_can_be_retried(w):
    parent = f"cap_readcheck_42_{w.operator().prepare()['fixture']}_a"

    def reject_once(kind, name, *, changes):
        if name == parent:
            assert changes == [uc.PermissionsChange(principal=EVAL, remove=[uc.Privilege.USE_CATALOG])]
            w.grants.update = w.change
            raise PermissionDenied("simulated rejection")
        return w.change(kind, name, changes=changes)

    w.grants.update = reject_once
    with pytest.raises(FixtureError):
        w.operator().cleanup()
    assert w.rights == {(parent, EVAL, uc.Privilege.USE_CATALOG)}
    w.operator().cleanup()
    assert not w.objects and not w.rights


@pytest.mark.parametrize("suffix, right", [
    ("", uc.Privilege.BROWSE), (".default", uc.Privilege.USE_SCHEMA), (".probe.marker", uc.Privilege.SELECT),
])
def test_unrelated_grant_blocks_verification_and_deletion_but_not_owned_revocations(w, suffix, right):
    target = f"cap_readcheck_42_{w.operator().prepare()['fixture']}_a{suffix}"
    foreign = (target, TRIAL, right)
    w.rights.add(foreign)
    with pytest.raises(FixtureError):
        w.operator().verify()
    with pytest.raises(FixtureError):
        w.operator().cleanup()
    assert w.rights == {foreign} and target in w.objects
    w.rights.remove(foreign)
    w.operator().cleanup()
    assert not w.objects


def test_unexpected_child_blocks_nonrecursive_cleanup_until_removed_by_its_owner(w):
    schema = f"cap_readcheck_42_{w.operator().prepare()['fixture']}_b.probe"
    child = schema + ".unrelated"
    w.objects[child] = uc.TableInfo(full_name=child, owner="other@example.invalid")
    with pytest.raises(FixtureError):
        w.operator().cleanup()
    assert child in w.objects and schema in w.objects and child not in w.writes + w.selects
    del w.objects[child]
    w.operator().cleanup()
    assert not w.objects
