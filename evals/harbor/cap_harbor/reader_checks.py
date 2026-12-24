"""Model-free Job preflight for a locked pair of data readers.

The caller binds both OAuth clients to the approved Job, workspace, principals
and lease. The probes cover only the supplied objects and their parent catalogs.
They do not establish data versions, grant access or produce a measurement.
"""

from __future__ import annotations

import contextlib
import logging
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from functools import partial

from databricks.sdk import WorkspaceClient
from databricks.sdk.core import ApiClient
from databricks.sdk.errors import DeadlineExceeded, NotFound, PermissionDenied, Unauthenticated
from databricks.sdk.service import catalog, sql
from requests.exceptions import Timeout as RequestTimeout

from cap_harbor import ontology_access
from cap_harbor.reader_policy import IDENT, is_uuid
from harbor_job import _short_timeout_api_client

_MAX_TABLES = 64
_SQL_SECONDS = 120
_SELECT = "SELECT 1 FROM IDENTIFIER(:target) WHERE FALSE LIMIT 0"
_TIMEOUTS = (TimeoutError, DeadlineExceeded, RequestTimeout)
_ISSUES = frozenset({"warehouse", "reader", "isolation", "access", "tools", "timeout", "cleanup"})


class ReaderCheckError(RuntimeError):
    """The controller may report issue without handling SDK error details."""

    def __init__(self, issue: str):
        self.issue = issue if type(issue) is str and issue in _ISSUES else "access"
        super().__init__(f"READER_CHECK_UNAVAILABLE: {self.issue}")


def _validate(clients, warehouse_id, tables, protected, domains) -> None:
    if (not os.environ.get("DATABRICKS_RUNTIME_VERSION") or type(clients) is not tuple or len(clients) != 2
            or any(c.config.auth_type != "oauth-m2m" or not is_uuid(c.config.client_id) for c in clients)
            or clients[0].config.client_id == clients[1].config.client_id
            or len({c.config.workspace_id for c in clients}) != 1
            or len({ontology_access._host(c).lower() for c in clients}) != 1):
        raise ReaderCheckError("reader")
    if type(warehouse_id) is not str or not re.fullmatch(r"[a-f0-9]{16}", warehouse_id):
        raise ReaderCheckError("warehouse")
    if type(domains) is not tuple or len(domains) != 2 or any(type(d) is not str for d in domains):
        raise ReaderCheckError("tools")
    try:
        for scope in domains:
            ontology_access.validate_scope(scope)
    except ValueError:
        raise ReaderCheckError("tools") from None
    if type(tables) is not tuple or len(tables) != 2:
        raise ReaderCheckError("access")
    groups = (*tables, protected)
    if any(type(group) is not tuple or not group for group in groups) or sum(map(len, groups)) > _MAX_TABLES:
        raise ReaderCheckError("access")
    # Each positive read implies USE CATALOG. Keep the readers' catalogs
    # separate from one another and from every protected catalog.
    seen = {"system", "hive_metastore", "samples"}
    for index, group in enumerate(groups):
        for name in group:
            if type(name) is not str or name.count(".") != 2 or not all(IDENT.fullmatch(p) for p in name.split(".")):
                raise ReaderCheckError("access")
        if len(set(group)) != len(group):
            raise ReaderCheckError("access")
        catalogs = {name.partition(".")[0] for name in group}
        if seen & catalogs or (index < 2 and len(catalogs) != 1):
            raise ReaderCheckError("isolation")
        seen.update(catalogs)


def _remaining(deadline: float) -> float:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError
    return remaining


def _select(api: sql.StatementExecutionAPI, warehouse: str, name: str, deadline: float) -> sql.StatementResponse:
    wait = min(50, int(_remaining(deadline)))
    if wait < 5:  # Smaller nonzero waits are invalid. Zero would be asynchronous.
        raise TimeoutError
    reply = api.execute_statement(
        statement=_SELECT, warehouse_id=warehouse, wait_timeout=f"{wait}s",
        on_wait_timeout=sql.ExecuteStatementRequestOnWaitTimeout.CANCEL, row_limit=1,
        parameters=[sql.StatementParameterListItem(name="target", value=".".join(f"`{p}`" for p in name.split(".")))],
    )
    if type(reply.statement_id) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", reply.statement_id):
        raise ReaderCheckError("access")
    return reply


def _cancel(client: WorkspaceClient, statement_id: str) -> None:
    """A cancel acknowledgment alone doesn't confirm a terminal state."""
    api = sql.StatementExecutionAPI(_short_timeout_api_client(client, timeout_seconds=6))
    api.cancel_execution(statement_id=statement_id)
    for attempt in range(3):
        if attempt:
            time.sleep(0.25)
        reply = api.get_statement(statement_id=statement_id)
        if reply.statement_id != statement_id:
            raise ValueError
        if reply.status and reply.status.state in (sql.StatementState.CANCELED, sql.StatementState.CLOSED,
                                                  sql.StatementState.FAILED, sql.StatementState.SUCCEEDED):
            return
    raise ValueError


def _readable(reply: sql.StatementResponse) -> bool:
    """Return True for success, False only for SQL insufficient privilege."""
    status = reply.status
    result, manifest = reply.result, reply.manifest
    if ((result and (result.row_count or result.data_array or result.external_links or result.next_chunk_index is not None
                     or result.next_chunk_internal_link))
            or (manifest and (manifest.total_row_count or manifest.truncated))):
        raise ValueError
    if status.state is sql.StatementState.SUCCEEDED and not status.error and status.sql_state is None:
        return True
    if status.error and status.error.error_code is sql.ServiceErrorCode.DEADLINE_EXCEEDED:
        raise TimeoutError
    if status.error and status.error.error_code is sql.ServiceErrorCode.UNAUTHENTICATED:
        raise ReaderCheckError("reader")
    # SDK 0.168.0 has a structured SQLSTATE, but no PERMISSION_DENIED
    # ServiceErrorCode. Never parse error text or count a warehouse/API 403.
    if (status.state is sql.StatementState.FAILED and status.sql_state == "42501"
            and (status.error is None or status.error.error_code in (None, sql.ServiceErrorCode.BAD_REQUEST))):
        return False
    raise ValueError


def _visible(api: ApiClient, name: str, *, workspace_id: str | None = None, denied_and_present=False) -> bool:
    """Check only the named objects. Never enumerate or fetch table definitions."""
    try:
        if "." in name:
            # Tables.exists includes BROWSE on the schema or its catalog.
            # A missing object cannot prove an access boundary.
            visible = catalog.TablesAPI(api).exists(full_name=name).table_exists
            if denied_and_present and visible is False:
                return False
            if visible is not True:
                raise ValueError
            return True
        # Catalogs.get in SDK 0.168.0 checks USE_CATALOG (or owner/admin)
        # and optionally BROWSE. Stream and close without reading CatalogInfo.
        headers = {"Accept": "application/json"}
        if workspace_id:
            headers["X-Databricks-Workspace-Id"] = workspace_id
        response = api.do("GET", f"/api/2.1/unity-catalog/catalogs/{name}",
                          query={"include_browse": True}, headers=headers, raw=True)
    except PermissionDenied as exc:
        if type(exc) is not PermissionDenied or exc.error_code != "PERMISSION_DENIED":
            raise
        return False
    response["contents"].close()
    return True


def _permissions(client, own, other, *, protected, warehouse_id, deadline, witnessed_keys) -> None:
    api = sql.StatementExecutionAPI(_short_timeout_api_client(client, timeout_seconds=55))
    # A positive compile as this reader exercises actual warehouse CAN_USE.
    for name in own + other + protected:
        try:
            reply = _select(api, warehouse_id, name, deadline)
        except (PermissionDenied, NotFound):
            # Rejection before statement acceptance concerns the warehouse.
            # A missing table instead arrives in the execution status.
            raise ReaderCheckError("warehouse") from None
        state = reply.status.state if reply.status else None
        if state in (None, sql.StatementState.PENDING, sql.StatementState.RUNNING):
            # A late result can confirm teardown, never grant access.
            _cancel(client, reply.statement_id)
            raise ReaderCheckError("timeout" if state else "access")
        _remaining(deadline)
        if state is sql.StatementState.CANCELED:
            raise TimeoutError
        if _readable(reply) != (name in own):
            raise ReaderCheckError("access" if name in own else "isolation")

    uc = _short_timeout_api_client(client)
    # Positive controls guard against a blanket denial of the UC endpoints.
    for group, expected in ((own, True), (other + protected, False)):
        for name in dict.fromkeys(t.partition(".")[0] for t in group):
            _remaining(deadline)
            if _visible(uc, name, workspace_id=client.config.workspace_id) != expected:
                raise ReaderCheckError("access" if expected else "isolation")
        for name in group:
            _remaining(deadline)
            # This branch is reached only after a definite SQL denial. A
            # false result is usable only together with positive existence
            # from the other reader or the protected operator check.
            if _visible(uc, name, denied_and_present=name in other or (name in protected and witnessed_keys)) != expected:
                raise ReaderCheckError("access" if expected else "isolation")
    _remaining(deadline)


def _ontology(client, scope: str, other: str) -> None:
    from cap_harbor.sandbox_check import _confirm_removed

    def confirm(lease):
        try:
            _confirm_removed(lease)
        except Exception:
            raise ReaderCheckError("cleanup") from None

    # _probe owns and releases each Sandbox, even on a lost response. A
    # negative scope needs a complete, unambiguous domain listing.
    if ontology_access._probe(client, scope, confirm_removed=confirm) != "verified":
        raise ReaderCheckError("tools")
    if other != "tools" and other != scope:
        status = ontology_access._probe(client, other, confirm_removed=confirm)
        if status != "domain_not_visible":
            raise ReaderCheckError("isolation" if status == "verified" else "tools")


def _both(pool: ThreadPoolExecutor, check, clients, scopes, fallback: str) -> None:
    def worker(side):
        try:
            check(clients[side], scopes[side], scopes[1 - side])
        except ontology_access.UnconfirmedSandboxCleanup:
            return "cleanup"
        except _TIMEOUTS:
            return "timeout"
        except Unauthenticated:
            return "reader"
        except ReaderCheckError as exc:
            return exc.issue
        except Exception:
            return fallback
        return None

    left, right = pool.map(worker, (0, 1))
    if left or right:
        # Never hide a confirmed exposure behind the peer's timeout.
        issue = next((category for category in ("cleanup", "isolation") if category in (left, right)), left or right)
        raise ReaderCheckError(issue)


def check_pair(
    clients: tuple[WorkspaceClient, WorkspaceClient],
    *,
    warehouse_id: str,
    tables: tuple[tuple[str, ...], tuple[str, ...]],
    protected: tuple[str, ...],
    domains: tuple[str, str] = ("tools", "tools"),
    witnessed_keys: bool = False,
) -> None:
    """Check two already identity-bound readers in a dedicated Job process.

    Run both sides together, then join both before starting Ontology or
    returning to the caller for grant cleanup. Only fixed failure codes leave.
    A tools-only scope checks discovery. Distinct named scopes also check
    that the peer cannot list the requested domain.
    """
    previous = logging.root.manager.disable
    stage = "reader"
    try:
        # SDK debug handlers may already hold stderr. Suppress once around
        # both workers, never independently in racing worker threads.
        logging.disable(max(previous, logging.CRITICAL))
        with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            _validate(clients, warehouse_id, tables, protected, domains)
            stage = "access"
            with ThreadPoolExecutor(max_workers=2) as pool:
                permissions = partial(_permissions, warehouse_id=warehouse_id, protected=protected, witnessed_keys=witnessed_keys is True,
                                      deadline=time.monotonic() + _SQL_SECONDS)
                _both(pool, permissions, clients, tables, "access")
                _both(pool, _ontology, clients, domains, "tools")
    except ReaderCheckError as exc:
        failure = exc.issue
    except Exception:
        failure = stage
    else:
        return
    finally:
        logging.disable(previous)
    # Leave the exception handler first so even __context__ carries no SDK error.
    raise ReaderCheckError(failure) from None
