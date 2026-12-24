"""Owner-side fixture for the optional reader-catalogs-v1 check.

Run once as the operator, outside the evaluation wheel. Use a fresh private
journal per check. The Job can neither grant access nor delete a resource.
See docs/studio-readers.md for the order of operations and recovery.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from databricks.sdk.errors import BadRequest, NotFound, PermissionDenied, Unauthenticated
from databricks.sdk.service import catalog as uc, sql

_SIDES = ("a", "b", "key")
_RIGHTS = (("catalog", uc.Privilege.USE_CATALOG), ("schema", uc.Privilege.USE_SCHEMA), ("table", uc.Privilege.SELECT))
_REJECTED = (BadRequest, NotFound, PermissionDenied, Unauthenticated)


class FixtureError(RuntimeError):
    """A fixed reason, never a statement result or a platform error."""


class _RejectedCreate(FixtureError):
    """A terminal failed CREATE response, distinct from a lost reply."""


def _require(condition, message):
    if not condition:
        raise FixtureError(message)


def _uuid(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value and uuid.UUID(value).int != 0
    except ValueError:
        return False


def _optional(get, name):
    try:
        return get(name)
    except NotFound:
        return None


class ReaderFixture:
    """Create three empty catalogs, bind the two readers, then verify and remove."""

    def __init__(self, w, *, workspace_id: str, warehouse_id: str, job_id: int,
                 expected_readers: tuple[str, str], journal: Path):
        self.w = w
        self.journal = Path(journal)
        self.warehouse = warehouse_id
        me = w.current_user.me()
        _require(re.fullmatch("[1-9][0-9]{0,18}", workspace_id) and str(w.get_workspace_id()) == workspace_id
                 and re.fullmatch("[a-f0-9]{16}", warehouse_id) and type(job_id) is int and job_id > 0, "wrong workspace")
        _require(me.active and "@" in me.user_name and any(g.display == "admins" for g in me.groups or []), "operator required")
        _require(isinstance(expected_readers, tuple) and len(expected_readers) == 2
                 and all(_uuid(v) for v in expected_readers) and len(set(expected_readers)) == 2, "two dedicated readers required")
        self.readers = dict(zip(("a", "b"), expected_readers, strict=True))
        self.owner = me.user_name
        self.binding = dict(workspace=workspace_id, warehouse=warehouse_id, job=job_id,
                            owner=hashlib.sha256(self.owner.encode()).hexdigest(), version=1)

    def _readers(self):
        job = self.w.jobs.get(job_id=self.binding["job"])
        _require(job.job_id == self.binding["job"] and job.settings.name == "cap-known-answer"
                 and self.w.warehouses.get(id=self.warehouse).name == "cap-evals", "wrong Job or warehouse")
        task, = job.settings.tasks
        wheel = task.python_wheel_task
        params = wheel.parameters
        _require(task.task_key == "known_answer_check" and wheel.package_name == "cap_kit_evals"
                 and wheel.entry_point == "run" and params[0] == "evals/harbor/cap_harbor/known_answer.py"
                 and params.count("--sandbox-check={{job.parameters.sandbox_check}}") == 1
                 and params.count("--job-run-id={{job.run_id}}") == 1, "wrong task")

        def argument(key):
            _require(params.count(key) == 1, "ambiguous binding")
            return params[params.index(key) + 1]

        match = re.fullmatch(r"/Volumes/([a-z0-9_]+)/cap_evals/harbor_runs", argument("--volume"))
        _require(match and argument("--trial-secret") == match[1] + ".cap_secrets.cap_trial_oauth", "wrong kit")
        first, second = job.run_as_user_name, argument("--trial-client-id")
        _require({"a": first, "b": second} == self.readers, "wrong reader identities")
        return self.readers.copy()

    def _save(self, state, *, initial=False):
        # Save intent before remote calls. A lost reply can then be reconciled
        # using a random ownership marker independent from the catalog name.
        with tempfile.NamedTemporaryFile(dir=self.journal.parent, mode="w", delete=False) as f:
            json.dump(state, f, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        try:
            if initial:
                os.link(f.name, self.journal)
            else:
                os.replace(f.name, self.journal)
        finally:
            Path(f.name).unlink(missing_ok=True)

    def _load(self):
        _require(self.journal.is_file() and not self.journal.is_symlink(), "missing private journal")
        state = json.loads(self.journal.read_text())
        _require(state["binding"] == self.binding and set(state["items"]) <= set(_SIDES)
                 and all(re.fullmatch("[a-f0-9]{32}", state[k]) for k in ("fixture", "marker"))
                 and state["readers"] == self.readers, "unrecognized journal")
        return state

    def _names(self, state, side):
        name = f"cap_readcheck_{self.binding['workspace']}_{state['fixture']}_{side}"
        return (name, name + ".probe", name + ".probe.marker")

    def _statement(self, statement, name):
        identifier = ".".join(f"`{part}`" for part in name.split("."))
        response = self.w.statement_execution.execute_statement(
            warehouse_id=self.warehouse, statement=statement, wait_timeout="50s", row_limit=1,
            on_wait_timeout=sql.ExecuteStatementRequestOnWaitTimeout.CANCEL,
            parameters=[sql.StatementParameterListItem(name="target", value=identifier)],
        )
        if statement.startswith("CREATE ") and response.status and response.status.state == sql.StatementState.FAILED:
            raise _RejectedCreate("creation refused")
        _require(response.status and response.status.state == sql.StatementState.SUCCEEDED
                 and not response.status.error and not (response.result and response.result.data_array), "statement failed")
        if statement.startswith("SELECT"):
            _require(response.manifest and response.manifest.total_row_count == 0
                     and not response.manifest.truncated, "table is not verified empty")

    def _identity(self, state, side, kind, *, optional=False):
        name, schema, table = self._names(state, side)
        target, get = {
            "catalog": (name, self.w.catalogs.get), "schema": (schema, self.w.schemas.get),
            "table": (table, self.w.tables.get), "default": (name + ".default", self.w.schemas.get),
        }[kind]
        obj = _optional(get, target)
        if optional and obj is None:
            return None
        record = state["items"][side]
        _require(obj is not None and obj.owner == self.owner, "owner changed")
        if kind != "default":
            _require(obj.comment == f"cap-readcheck-{state['marker']}-{side}", "marker changed")
        if kind == "catalog":
            _require(obj.name == name and obj.catalog_type == uc.CatalogType.MANAGED_CATALOG
                     and type(obj.created_at) is int and obj.created_at > 0, "unexpected catalog")
            identity = obj.created_at
        else:
            _require(obj.full_name == target, "name changed")
            if kind == "table":
                _require(obj.table_type == uc.TableType.MANAGED and obj.data_source_format == uc.DataSourceFormat.DELTA
                         and obj.deleted_at is None, "unexpected table")
                identity = obj.table_id
            else:
                identity = obj.schema_id
            _require(_uuid(identity), "missing object ID")
        if kind in record:
            _require(record[kind] == identity, "object replaced")
        else:
            _require(record["creating"] == ("catalog" if kind == "default" else kind), "unowned object")
        return identity

    def _remember(self, state, side, *, recovery=False):
        # If a CREATE reply was lost, capture the first verified identity
        # durably before any read of the table contents or subsequent retry.
        record = state["items"][side]
        kind = record["creating"]
        _require(kind in ("catalog", "schema", "table"), "unknown creation")
        identity = self._identity(state, side, kind)
        if kind == "catalog":
            default = self._identity(state, side, "default", optional=True)
            if default and recovery:
                # Automatic defaults have no private marker. In the absence
                # of a recorded ID require the same creation event.
                info = self.w.schemas.get(self._names(state, side)[0] + ".default")
                _require(info.schema_id == default and info.created_at == identity
                         and info.created_by == self.owner, "unverified default schema")
            record["default"] = default
        record[kind] = identity
        record["creating"] = None
        self._save(state)

    def _default(self, state, side):
        name = self._names(state, side)[0] + ".default"
        expected = state["items"][side]["default"]
        _require(self._identity(state, side, "default", optional=True) == expected, "default schema changed")
        if expected:
            _require(not self._grants("schema", name), "unexpected default schema privileges")

    def _isolated(self, state, side):
        name = self._names(state, side)[0]
        self._identity(state, side, "catalog")
        bindings = list(self.w.workspace_bindings.get_bindings("catalog", name))
        _require(self.w.catalogs.get(name).isolation_mode == uc.CatalogIsolationMode.ISOLATED
                 and len(bindings) == 1 and str(bindings[0].workspace_id) == self.binding["workspace"]
                 and bindings[0].binding_type == uc.WorkspaceBindingBindingType.BINDING_TYPE_READ_WRITE,
                 "catalog not bound exclusively to the approved workspace")
        self._default(state, side)

    def _grants(self, kind, name):
        result = self.w.grants.get(kind, name, max_results=0)
        _require(not result.next_page_token, "incomplete privilege list")
        return {(a.principal, right) for a in result.privilege_assignments or [] if a.principal != self.owner
                for right in a.privileges or []}

    @contextmanager
    def _creating(self, state, side, kind):
        record = state["items"][side]
        record["creating"] = kind
        self._save(state)
        try:
            yield
        except (*_REJECTED, _RejectedCreate):
            # Only a terminal refusal AND independent absence permit removing
            # a verified parent without first recording a child identity.
            record["rejected"] = kind
            self._save(state)
            raise
        self._remember(state, side)

    def _create(self, state, side):
        name, schema, table = self._names(state, side)
        marker = f"cap-readcheck-{state['marker']}-{side}"
        _require(_optional(self.w.catalogs.get, name) is None, "catalog already exists")
        state["items"][side] = {"grants": {}, "deletions": {}}
        with self._creating(state, side, "catalog"):
            self._statement(f"CREATE CATALOG IDENTIFIER(:target) COMMENT '{marker}'", name)
        self.w.catalogs.update(name, isolation_mode=uc.CatalogIsolationMode.ISOLATED)
        self._isolated(state, side)
        with self._creating(state, side, "schema"):
            self.w.schemas.create(name="probe", catalog_name=name, comment=marker)
        with self._creating(state, side, "table"):
            self._statement(f"CREATE TABLE IDENTIFIER(:target) (probe INT) USING DELTA COMMENT '{marker}'", table)

    def _verify(self, state, *, granted):
        _require(set(state["items"]) == set(_SIDES) and self._readers() == state["readers"], "incomplete or stale fixture")
        for side in _SIDES:
            self._isolated(state, side)
            for (kind, right), name in zip(_RIGHTS, self._names(state, side), strict=True):
                _require(kind in state["items"][side], "missing identity")
                self._identity(state, side, kind)
                expected = {(state["readers"][side], right)} if granted and side != "key" else set()
                _require(self._grants(kind, name) == expected, "unexpected privileges")
            self._statement("SELECT 1 FROM IDENTIFIER(:target) LIMIT 1", self._names(state, side)[2])
        ids = [state["items"][s]["table"] for s in _SIDES]
        _require(len(set(ids)) == 3, "duplicate table ID")
        return {"fixture": state["fixture"], "table_ids": ids}

    def prepare(self):
        state = dict(binding=self.binding, readers=self._readers(), fixture=uuid.uuid4().hex, marker=uuid.uuid4().hex, items={})
        _require(not self.journal.exists(), "use a new journal")
        self._save(state, initial=True)
        try:
            for side in _SIDES:
                self._create(state, side)
            self._verify(state, granted=False)
            for side, reader in state["readers"].items():
                self._isolated(state, side)
                for (kind, right), name in zip(_RIGHTS, self._names(state, side), strict=True):
                    self._identity(state, side, kind)
                    _require(not self._grants(kind, name), "unexpected privilege")
                    state["items"][side]["grants"][kind] = "adding"
                    self._save(state)
                    try:
                        self.w.grants.update(kind, name, changes=[uc.PermissionsChange(principal=reader, add=[right])])
                    except _REJECTED:
                        state["items"][side]["grants"][kind] = "rejected"
                        self._save(state)
                        raise
                    state["items"][side]["grants"][kind] = "added"
                    self._save(state)
            return self._verify(state, granted=True)
        except BaseException:
            self.cleanup()
            raise

    def verify(self):
        return self._verify(self._load(), granted=True)

    @contextmanager
    def scoped(self):
        """Keep the operator witness valid for one check, including a failed Job."""
        witness = self.prepare()
        try:
            yield witness
        finally:
            try:
                _require(self.verify() == witness, "fixture changed during the check")
            finally:
                self.cleanup()

    def _present(self, state, side, kind):
        record = state["items"][side]
        if not record.get(kind):
            return False
        actual = self._identity(state, side, kind, optional=True)
        deletion = record["deletions"].get(kind)
        if actual is None:
            _require(deletion in ("sent", "absent"), "object disappeared before deletion")
            return False
        _require(deletion != "absent", "a removed object has returned")
        return True

    def _revoke(self, state, side, kind, target, right):
        grants = state["items"][side]["grants"]
        previous = grants.get(kind)
        if side != "key" and previous in ("adding", "added"):
            reader = state["readers"][side]
            if (reader, right) in self._grants(kind, target):
                grants[kind] = "removing"
                self._save(state)
                try:
                    self.w.grants.update(kind, target, changes=[uc.PermissionsChange(principal=reader, remove=[right])])
                except _REJECTED:
                    # Only a definite rejection is safe to reissue. A lost
                    # reply might precede an independent grant by an admin.
                    grants[kind] = previous
                    self._save(state)
                    raise
            grants[kind] = "removed"
            self._save(state)
        _require(not self._grants(kind, target), "unexpected privileges remain")

    def _remove(self, state, side):
        record = state["items"][side]
        if kind := record["creating"]:
            if record.get("rejected") == kind and self._identity(state, side, kind, optional=True) is None:
                record["creating"] = None
                self._save(state)
            else:
                self._remember(state, side, recovery=True)
        if not self._present(state, side, "catalog"):
            return
        name, schema, table = self._names(state, side)
        pending = False
        for (kind, right), target in zip(_RIGHTS, (name, schema, table), strict=True):
            if not self._present(state, side, kind):
                continue
            try:
                self._revoke(state, side, kind, target, right)
            except Exception:
                pending = True
        _require(not pending, "verify remaining grants")
        # Never cascade. Verify each owned object immediately before deletion.
        for kind, target, delete in (
            ("table", table, self.w.tables.delete),
            ("schema", schema, self.w.schemas.delete),
            ("default", name + ".default", self.w.schemas.delete),
            ("catalog", name, self.w.catalogs.delete),
        ):
            if not self._present(state, side, kind):
                continue
            _require(not self._grants("schema" if kind == "default" else kind, target), "unexpected privileges")
            if kind == "table":
                self._statement("SELECT 1 FROM IDENTIFIER(:target) LIMIT 1", table)
            self._identity(state, side, kind)
            record["deletions"][kind] = "sent"
            self._save(state)
            try:
                delete(target, **({} if kind == "table" else {"force": False}))
            except _REJECTED:
                del record["deletions"][kind]
                self._save(state)
                raise
            for attempt in range(6):
                if self._identity(state, side, kind, optional=True) is None:
                    record["deletions"][kind] = "absent"
                    self._save(state)
                    break
                _require(attempt < 5, "unconfirmed deletion")
                time.sleep(1)

    def cleanup(self):
        state = self._load()
        unresolved = []
        for side in state["items"]:
            try:
                self._remove(state, side)
            except Exception:
                unresolved.append(side)
        if unresolved:
            raise FixtureError("verify cleanup for " + ", ".join(unresolved))
