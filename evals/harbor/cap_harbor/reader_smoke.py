"""One permitted cap-known-answer health check. No study, data or model evidence.

SDK 0.168.0 Tables.create supports only external Delta tables. Use warehouse
DDL for a new, empty managed table. Tables.delete accepts only a full name,
so recheck the independent creation marker, owner and UUID just before removal.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import time
import uuid
from functools import partial

from databricks.sdk import WorkspaceClient
from databricks.sdk.core import Config
from databricks.sdk.errors import NotFound, PermissionDenied, Unauthenticated
from databricks.sdk.service import catalog, sql

from cap_harbor import ontology_access, reader_checks, sandbox_check
from cap_harbor.reader_policy import is_uuid
from cap_harbor.sandbox_lifecycle import SandboxTransport
from harbor_job import _short_timeout_api_client


class _Issue(Exception):
    """Only fixed local codes may be reported."""


class _Report:
    def __init__(self):
        self.steps = {}
        self.failed = None
        self.summary = {"steps": self.steps, "table_absent": None, "sandbox_absent": None}

    @contextlib.contextmanager
    def step(self, name, success="ok", *, independent=False, before=None):
        started = time.monotonic()
        result = {"code": success}
        authorized = False
        try:
            if before is not None:
                before()
            authorized = True
            yield result
        except Exception as exc:
            code = "unavailable"
            if type(exc) is _Issue:
                code = exc.args[0]
            elif isinstance(exc, reader_checks._TIMEOUTS):
                code = "timeout"
            elif isinstance(exc, PermissionDenied):
                code = "api_denied" if exc.error_code == "PERMISSION_DENIED" else "api_inconclusive"
            elif isinstance(exc, NotFound):
                code = "not_found"
            elif isinstance(exc, Unauthenticated):
                code = "unauthenticated"
            result["code"] = code
            self.failed = self.failed or name
            # A probe can fail independently. A lost permit stops the entire check.
            if not independent or not authorized:
                raise
        finally:
            self.steps[name] = {**result, "elapsed_ms": int((time.monotonic() - started) * 1000)}


def _terminal(client, response):
    sid = response.statement_id
    if not isinstance(sid, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", sid):
        raise _Issue("invalid_statement")
    state = response.status.state if response.status else None
    if state in (None, sql.StatementState.PENDING, sql.StatementState.RUNNING):
        reader_checks._cancel(client, sid)
        raise TimeoutError
    if state == sql.StatementState.CANCELED:
        raise TimeoutError
    return reader_checks._readable(response)


def _trial(w, a, active):
    # The cleanup-v1 client has a fixed 10s timeout. Use the same bound
    # cap-trial credential once, with 55s for identity, SQL and exec-sync.
    if not os.environ.get("DATABRICKS_RUNTIME_VERSION") or w.config.auth_type != "runtime":
        raise _Issue("unverified_job")
    host = w.config.host.rstrip("/")
    value = w.secrets_uc.get_secret(a.trial_secret, include_value=True).effective_value
    if not isinstance(value, str) or not value.strip():
        raise _Issue("unavailable")
    active()
    trial = WorkspaceClient(config=Config(host=host, client_id=a.trial_client_id, client_secret=value,
                                          auth_type="oauth-m2m", http_timeout_seconds=55,
                                          retry_timeout_seconds=1, http_adapter=SandboxTransport()))
    active()
    if (trial.config.host.rstrip("/") != host or trial.config.auth_type != "oauth-m2m"
            or trial.config.client_id != a.trial_client_id or trial.current_user.me().user_name != a.trial_client_id):
        raise _Issue("identity_unverified")
    return trial


def _access(client, warehouse, name, expected):
    api = sql.StatementExecutionAPI(_short_timeout_api_client(client, timeout_seconds=55))
    deadline = time.monotonic() + 55
    response = reader_checks._select(api, warehouse, name, deadline)
    readable = _terminal(client, response)
    reader_checks._remaining(deadline)
    if readable != expected:
        raise _Issue("unexpected_read" if readable else "unexpected_denial")


def _metadata(trial, name, sql_denied):
    # BROWSE can expose metadata even when SQL access was denied. A false
    # existence response alone cannot establish an authorization decision.
    api = catalog.TablesAPI(_short_timeout_api_client(trial, timeout_seconds=55))
    try:
        visible = api.exists(full_name=name).table_exists
    except PermissionDenied as exc:
        if type(exc) is PermissionDenied and exc.error_code == "PERMISSION_DENIED":
            return "permission_denied"
        raise
    if visible is True:
        raise _Issue("visible")
    if visible is False:
        if sql_denied:
            return "hidden"
        raise _Issue("false_inconclusive")
    raise _Issue("unknown")


def _table(w, trial, kit, owner, warehouse, active, report):
    name = f"{kit}.cap_evals.cap_reader_smoke_{uuid.uuid4().hex}"
    marker = f"cap-reader-smoke-{uuid.uuid4().hex}"
    target = sql.StatementParameterListItem(name="target", value=".".join(f"`{p}`" for p in name.split(".")))
    api = sql.StatementExecutionAPI(_short_timeout_api_client(w, timeout_seconds=55))

    def execute(statement):
        reply = api.execute_statement(
            statement=statement, parameters=[target], warehouse_id=warehouse, wait_timeout="50s",
            on_wait_timeout=sql.ExecuteStatementRequestOnWaitTimeout.CANCEL, row_limit=1,
        )
        if not _terminal(w, reply):
            raise _Issue("unexpected_denial")
        return reply

    def identity():
        # Tables.get in SDK 0.168.0 has no field mask. Owner and table_id
        # are optional TableInfo strings. Both must be present and exact.
        info = w.tables.get(full_name=name)
        if (info.full_name != name or info.owner != owner or not is_uuid(info.table_id) or info.comment != marker
                or info.deleted_at is not None or info.created_by not in (None, owner)
                or info.table_type != catalog.TableType.MANAGED or info.data_source_format != catalog.DataSourceFormat.DELTA):
            raise _Issue("identity_unverified")
        return info.table_id

    with report.step("table_preflight"):
        if w.tables.exists(full_name=name).table_exists is not False:
            raise _Issue("name_unavailable")
        active()
    table_id = None
    report.summary["table_absent"] = False
    try:
        with report.step("create"):
            # No overwrite, location, AS SELECT, INSERT or privilege mutation.
            execute(f"CREATE TABLE IDENTIFIER(:target) (probe INT) USING DELTA COMMENT '{marker}'")
        with report.step("owner"):
            table_id = identity()
        with report.step("grants"):
            grants = w.grants.get(securable_type="table", full_name=name, max_results=0)
            if grants.privilege_assignments or grants.next_page_token:
                raise _Issue("unexpected_grants")
        with report.step("empty"):
            # Only a constant could be returned. _readable rejects even one row.
            active()
            reply = execute("SELECT 1 FROM IDENTIFIER(:target) LIMIT 1")
            if not reply.manifest or reply.manifest.total_row_count != 0:
                raise _Issue("empty_unverified")
        with report.step("eval_sql", "readable"):
            active()
            _access(w, warehouse, name, True)
        denied = False
        with report.step("trial_sql", "sql_denied", independent=True):
            active()
            _access(trial, warehouse, name, False)
            denied = True
        with report.step("trial_metadata", independent=True) as result:
            active()
            visibility = _metadata(trial, name, denied)
            # Recheck the original table after both reads before reporting hidden metadata.
            if identity() != table_id:
                raise _Issue("identity_changed")
            result["code"] = visibility
    finally:
        # Reconcile a lost CREATE reply only through our unguessable marker.
        # Expiry or cancellation must never skip teardown.
        with report.step("table_cleanup", "absent"):
            if table_id is None:
                # A lost CREATE reply may precede UC visibility. Look for
                # our exact marker for longer than the SQL wait budget.
                # Do not reissue CREATE or treat early absence as success.
                for attempt in range(31):
                    try:
                        table_id = identity()
                        break
                    except NotFound:
                        if attempt == 30:
                            raise _Issue("create_unconfirmed") from None
                        time.sleep(3)
            if identity() != table_id:
                raise _Issue("identity_changed")
            try:
                w.tables.delete(full_name=name)
            finally:
                # A delete acknowledgment is insufficient. Check even on a lost reply.
                for attempt in range(6):
                    try:
                        current_id = identity()
                    except NotFound:
                        report.summary["table_absent"] = True
                        break
                    if current_id != table_id:
                        raise _Issue("identity_changed")
                    if attempt == 5:
                        raise _Issue("still_present")
                    time.sleep(1)


def _tools(trial, active, report):
    with report.step("inventory"):
        before = sandbox_check._counts(trial.sandbox)
        report.summary["before"] = before

    def removed(lease):
        with report.step("sandbox_cleanup", "absent"):
            sandbox_check._confirm_removed(lease)
            report.summary["sandbox_absent"] = True

    try:
        with report.step("tools", "discovered"):
            active()
            report.summary["sandbox_absent"] = False
            if ontology_access._probe(trial, "tools", confirm_removed=removed, before_exec=active) != "verified":
                raise _Issue("discovery_unverified")
            if report.summary["sandbox_absent"] is not True:
                raise _Issue("cleanup_unverified")
    finally:
        with report.step("recount", "unchanged"):
            after = sandbox_check._counts(trial.sandbox)
            report.summary["after"] = after
            if after != before:
                raise _Issue("inventory_changed")


def _workspace(a, report, mode):
    with report.step("job_binding"):
        w = sandbox_check._workspace(a)
        kit = a.volume.split("/")[2]
        owner = w.current_user.me().user_name
        if (a.sandbox_check != mode or not re.fullmatch(r"[a-z0-9_]{1,255}", kit)
                or kit in ("system", "hive_metastore", "samples") or a.model != "anthropic/unused"
                or a.image_schema != f"{kit}.cap_images" or a.trial_secret != f"{kit}.cap_secrets.cap_trial_oauth"
                or not is_uuid(owner) or not is_uuid(a.trial_client_id) or owner == a.trial_client_id):
            raise _Issue("invalid_binding")
    return w, kit, owner


def _warehouse(w, report):
    with report.step("warehouse"):
        matches = [item.id for item in w.warehouses.list() if item.name == "cap-evals"]
        if len(matches) != 1 or not re.fullmatch(r"[0-9a-f]{16}", matches[0] or ""):
            raise _Issue("warehouse_unverified")
        return matches[0]


def _run(a, report):
    w, kit, owner = _workspace(a, report, "readers-v1")
    with report.step("permit"):
        end, attempt = sandbox_check._permit(w, a)
        active = partial(sandbox_check._recheck, w, a, end, attempt)
        active()
    with report.step("trial_identity"):
        trial = _trial(w, a, active)
        active()
    _table(w, trial, kit, owner, _warehouse(w, report), active, report)
    _tools(trial, active, report)


def check(a) -> None:
    """The only output is a bounded diagnostic for the operator. Never write a result or a receipt."""
    report = _Report()
    with sandbox_check._quiet():
        try:
            _run(a, report)
        except Exception:
            report.failed = report.failed or "unavailable"
    report.summary["status"] = "failed" if report.failed else "passed"
    print("CAP_READER_SMOKE_V1 " + json.dumps(report.summary, sort_keys=True), flush=True)
    if report.failed:
        raise RuntimeError(f"SANDBOX_CHECK_UNAVAILABLE: {report.failed}") from None
