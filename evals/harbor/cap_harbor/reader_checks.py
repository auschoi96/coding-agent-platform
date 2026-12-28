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
from cap_harbor.reader_policy import ENV, ID, IDENT, SIDES, ReaderError, is_uuid
from cap_harbor.sandbox_identity import DRIVER_SCOPES
from harbor_job import _short_timeout_api_client

_MAX_TABLES = 64
_SQL_SECONDS = 120
_MEMBERSHIP_DELAYS = (3, 7, 15, 25, 40, 60, 60, 60, 60)
_SELECT = "SELECT 1 FROM IDENTIFIER(:target) WHERE FALSE LIMIT 0"
_MEMBERSHIP = "SELECT current_user(), is_account_group_member(:group_name)"
_MODEL_GROUP = re.compile(rf"cap-study-model-({ID.pattern})-{ENV.pattern}-coding_(?:astra|default)")
_TIMEOUTS = (TimeoutError, DeadlineExceeded, RequestTimeout)
_ISSUES = frozenset({"warehouse", "reader", "isolation", "metadata", "definition", "sandbox_scope", "access", "tools", "timeout", "cleanup",
                     "sql_definition", "sql_columns", "mcp_definition",
                     "model", "membership", "execution", "credential", "identity"})


class ReaderCheckError(RuntimeError):
    """The controller may report issue without handling SDK error details."""

    def __init__(self, issue: str, side: str | None = None):
        self.issue = issue if type(issue) is str and issue in _ISSUES else "access"
        self.side = side if type(side) is str and side in SIDES else None
        super().__init__(f"READER_CHECK_UNAVAILABLE: {self.issue}")


def _validate(clients, warehouse_id, tables, protected, domains, group) -> None:
    if (not os.environ.get("DATABRICKS_RUNTIME_VERSION") or type(clients) is not tuple or len(clients) != 2
            or any(c.config.auth_type != "oauth-m2m" or not is_uuid(c.config.client_id) for c in clients)
            or clients[0].config.client_id == clients[1].config.client_id
            or len({c.config.workspace_id for c in clients}) != 1
            or len({ontology_access._host(c).lower() for c in clients}) != 1):
        raise ReaderCheckError("reader")
    match = _MODEL_GROUP.fullmatch(group) if type(group) is str else None
    workspace = clients[0].config.workspace_id
    if not match or (workspace is not None and str(workspace) != match[1]):
        raise ReaderCheckError("model")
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


def _execute(api, warehouse, deadline, statement, parameter) -> sql.StatementResponse:
    wait = min(50, int(_remaining(deadline)))
    if wait < 5:  # Smaller nonzero waits are invalid. Zero would be asynchronous.
        raise TimeoutError
    reply = api.execute_statement(
        statement=statement, warehouse_id=warehouse, wait_timeout=f"{wait}s",
        on_wait_timeout=sql.ExecuteStatementRequestOnWaitTimeout.CANCEL, row_limit=1,
        parameters=[parameter],
    )
    if type(reply.statement_id) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", reply.statement_id):
        raise ValueError
    return reply


def _select(api: sql.StatementExecutionAPI, warehouse: str, name: str, deadline: float) -> sql.StatementResponse:
    target = ".".join(f"`{p}`" for p in name.split("."))
    return _execute(api, warehouse, deadline, _SELECT, sql.StatementParameterListItem(name="target", value=target))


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


def _terminal(client, reply, deadline):
    state = reply.status.state if reply.status else None
    if state in (None, sql.StatementState.PENDING, sql.StatementState.RUNNING):
        # A late result can confirm teardown, never grant access.
        _cancel(client, reply.statement_id)
        if state is None:
            raise ValueError
        raise TimeoutError
    _remaining(deadline)
    if state is sql.StatementState.CANCELED:
        raise TimeoutError


def _membership_once(client, *, group, warehouse_id, deadline):
    """The SQL engine must see the exact reader and its approved account group."""
    api = sql.StatementExecutionAPI(_short_timeout_api_client(client, timeout_seconds=55))
    try:
        reply = _execute(api, warehouse_id, deadline, _MEMBERSHIP,
                         sql.StatementParameterListItem(name="group_name", value=group))
    except (PermissionDenied, NotFound):
        raise ReaderCheckError("warehouse") from None
    _terminal(client, reply, deadline)
    status, result, manifest = reply.status, reply.result, reply.manifest
    if status.error and status.error.error_code is sql.ServiceErrorCode.UNAUTHENTICATED:
        raise ReaderCheckError("credential")
    if status.error and status.error.error_code is sql.ServiceErrorCode.DEADLINE_EXCEEDED:
        raise TimeoutError
    if (status.state is not sql.StatementState.SUCCEEDED or status.error or status.sql_state is not None
            or not result or result.external_links or result.next_chunk_index is not None or result.next_chunk_internal_link
            or result.row_count not in (None, 1) or result.row_offset not in (None, 0) or result.chunk_index not in (None, 0)
            or (manifest and (manifest.truncated or manifest.total_row_count not in (None, 1)
                              or manifest.total_chunk_count not in (None, 1) or len(manifest.chunks or []) > 1
                              or manifest.format not in (None, sql.Format.JSON_ARRAY)
                              or (manifest.schema and manifest.schema.column_count not in (None, 2))))):
        raise ReaderCheckError("execution")
    # SDK JSON_ARRAY encodes each non-null SQL value as a string.
    rows = result.data_array
    if type(rows) is not list or len(rows) != 1 or type(rows[0]) is not list or len(rows[0]) != 2:
        raise ReaderCheckError("execution")
    identity, member = rows[0]
    if identity != client.config.client_id:
        raise ReaderCheckError("identity")
    if member not in ("true", "false"):
        raise ReaderCheckError("membership")
    return member == "true"


def _membership(client, *, group, warehouse_id, deadline):
    # Workspace and account SCIM may agree before the warehouse observes a
    # new member. Retry only a well-formed false for the right SQL identity.
    # Never repeat a mutation, a permission error, or a malformed response.
    for delay in (0, *_MEMBERSHIP_DELAYS):
        if delay:
            if _remaining(deadline) < delay + 5:
                break
            time.sleep(delay)
        if _membership_once(client, group=group, warehouse_id=warehouse_id, deadline=deadline):
            return
    raise ReaderCheckError("membership")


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


def _metadata_access(api, kind, name, workspace_id, *, control=False, browse=True):
    """Probe an exact resource. Never consume a table definition or send a row to a reader."""
    headers = {"Accept": "application/json"}
    if workspace_id:
        headers["X-Databricks-Workspace-Id"] = workspace_id
    # A successful table GET itself disqualifies this exception. For parents,
    # reject descriptive fields even when only selective metadata was returned.
    stream = control or kind == "tables"
    try:
        reply = api.do("GET", f"/api/2.1/unity-catalog/{kind}/{name}",
                       query={"include_browse": browse}, headers=headers, raw=stream)
    except PermissionDenied as exc:
        if type(exc) is not PermissionDenied or exc.error_code != "PERMISSION_DENIED":
            raise
        return False
    if stream:
        reply["contents"].close()
        return True
    # A bare name or an exact fully-qualified name is the only information
    # already supplied to the probe. Owners, comments, identifiers, extra
    # fields and malformed replies must never qualify as name-only access.
    if (not isinstance(reply, dict) or reply.get("name") != name.split(".")[-1]
            or reply.get("full_name", name) != name or reply.get("catalog_name", name.split(".")[0]) != name.split(".")[0]
            or type(reply.get("browse_only", False)) is not bool
            or set(reply) - {"name", "full_name", "catalog_name", "browse_only"}):
        raise ReaderCheckError("definition")
    return True


def _name_scope(api, group, workspace_id, deadline):
    """Record a uniform visibility bit per category, never the object names or responses."""
    mask = []
    for kind, scope in (("catalogs", 1), ("schemas", 2), ("tables", 3)):
        observations = set()
        for name in dict.fromkeys(".".join(t.split(".")[:scope]) for t in group):
            # The BROWSE projection and regular GET are independent. Verify
            # both even when one returns only a name or denies access.
            access = []
            for browse in (True, False):
                _remaining(deadline)
                visible = _metadata_access(api, kind, name, workspace_id, browse=browse)
                if kind == "tables" and visible:
                    raise ReaderCheckError("definition")
                access.append(visible)
            if kind == "tables":
                _remaining(deadline)
                observations.add((_visible(api, name, denied_and_present=True),))
            else:
                observations.add(tuple(access))
        if len(observations) != 1:
            raise ReaderCheckError("metadata")
        mask.extend(observations.pop())
    return tuple(mask)


def _restricted_metadata(client, api, warehouse, forbidden, deadline):
    """SQL is still available with no catalog API scope. Check definitions independently of SELECT."""
    for name in forbidden:
        target = ".".join(f"`{p}`" for p in name.split("."))
        reply = _execute(api, warehouse, deadline, "DESCRIBE TABLE IDENTIFIER(:target)",
                         sql.StatementParameterListItem(name="target", value=target))
        _terminal(client, reply, deadline)
        # One metadata row at most. No table contents, no parsing error strings.
        if reply.status.state is sql.StatementState.SUCCEEDED or _readable(reply):
            raise ReaderCheckError("sql_definition")
    # Check the information schema as well. Only ask about these registered
    # objects. A silent empty result and an explicit SQL denial both hide them.
    for catalog_name in dict.fromkeys(t.split(".")[0] for t in forbidden):
        pairs = [t.partition(".")[2] for t in forbidden if t.startswith(catalog_name + ".")]
        statement = ("SELECT 1 FROM IDENTIFIER(:target) WHERE concat(table_schema, '.', table_name) IN ("
                     + ", ".join(f"'{p}'" for p in pairs) + ") LIMIT 1")
        reply = _execute(api, warehouse, deadline, statement, sql.StatementParameterListItem(
            name="target", value=f"`{catalog_name}`.information_schema.columns"))
        _terminal(client, reply, deadline)
        if reply.result and (reply.result.row_count or reply.result.data_array):
            raise ReaderCheckError("sql_columns")
        _readable(reply)  # Reject missing objects, timeouts and ambiguous errors.


def _permissions(client, own, other, *, protected, warehouse_id, deadline, witnessed_keys, allow_synthetic_names=False,
                 restricted_sandbox=False, controlled_query=False):
    api = sql.StatementExecutionAPI(_short_timeout_api_client(client, timeout_seconds=55))
    # A positive compile as this reader exercises actual warehouse CAN_USE.
    for name in own + other + protected:
        try:
            reply = _select(api, warehouse_id, name, deadline)
        except (PermissionDenied, NotFound):
            # Rejection before statement acceptance concerns the warehouse.
            # A missing table instead arrives in the execution status.
            raise ReaderCheckError("warehouse") from None
        _terminal(client, reply, deadline)
        if _readable(reply) != (name in own):
            raise ReaderCheckError("access" if name in own else "isolation")

    if controlled_query:
        # The reader can still describe an object it cannot read. Trials get no
        # SQL credential, so check the compiler that stands between them.
        from cap_harbor.reader_tool import check_policy

        check_policy(own, other + protected)
        _remaining(deadline)
        return
    if restricted_sandbox:
        _restricted_metadata(client, api, warehouse_id, other + protected, deadline)
        return

    uc = _short_timeout_api_client(client)
    # Positive controls guard against a blanket denial of the UC endpoints.
    for group, expected in ((own, True), (other + protected, False)):
        if not expected and allow_synthetic_names:
            workspace = client.config.workspace_id
            for kind, name in (("catalogs", own[0].partition(".")[0]), ("schemas", own[0].rsplit(".", 1)[0]), ("tables", own[0])):
                # The ordinary positive control already checked the catalog with BROWSE.
                for browse in ((False,) if kind == "catalogs" else (True, False)):
                    _remaining(deadline)
                    if not _metadata_access(uc, kind, name, workspace, control=True, browse=browse):
                        raise ReaderCheckError("access")
            result = tuple(_name_scope(uc, targets, workspace, deadline) for targets in (other, protected))
            _remaining(deadline)
            return result
        for name in dict.fromkeys(t.partition(".")[0] for t in group):
            _remaining(deadline)
            if _visible(uc, name, workspace_id=client.config.workspace_id) != expected:
                raise ReaderCheckError("access" if expected else "metadata")
        for name in group:
            _remaining(deadline)
            # This branch is reached only after a definite SQL denial. A
            # false result is usable only together with positive existence
            # from the other reader or the protected operator check.
            if _visible(uc, name, denied_and_present=name in other or (name in protected and witnessed_keys)) != expected:
                raise ReaderCheckError("access" if expected else "metadata")
    _remaining(deadline)


def _ontology(client, scope: str, other: str, *, controls=None, warehouse=None) -> None:
    from cap_harbor.sandbox_check import _confirm_removed

    def confirm(lease):
        try:
            _confirm_removed(lease)
        except Exception:
            raise ReaderCheckError("cleanup") from None

    # _probe owns and releases each Sandbox, even on a lost response. A
    # negative scope needs a complete, unambiguous domain listing.
    options = {} if controls is None else {"reader_controls": controls[client.config.client_id]}
    if warehouse is not None:
        options["warehouse"] = warehouse
    def probe(target):
        result = ontology_access._probe(client, target, confirm_removed=confirm, **options)
        if controls is not None and result in ("definition", "sandbox_scope"):
            raise ReaderCheckError("mcp_definition" if result == "definition" else "sandbox_scope")
        return result

    if probe(scope) != "verified":
        raise ReaderCheckError("tools")
    if other != "tools" and other != scope:
        status = probe(other)
        if status != "domain_not_visible":
            raise ReaderCheckError("isolation" if status == "verified" else "tools")


def _both(pool: ThreadPoolExecutor, check, clients, scopes, fallback: str):
    results = [None, None]
    def worker(side):
        try:
            args = () if scopes is None else (scopes[side], scopes[1 - side])
            results[side] = check(clients[side], *args)
        except ontology_access.UnconfirmedSandboxCleanup:
            return "cleanup"
        except _TIMEOUTS:
            return "timeout"
        except Unauthenticated:
            return "credential" if scopes is None else "reader"
        except ReaderCheckError as exc:
            return exc.issue
        except ReaderError as exc:
            return exc.issue if exc.issue in ("sandbox_scope", "isolation") else fallback
        except Exception:
            return fallback
        return None

    left, right = pool.map(worker, (0, 1))
    if left or right:
        # Never hide a confirmed exposure behind the peer's timeout.
        issue = next((category for category in ("cleanup", "isolation", "sql_definition", "sql_columns", "mcp_definition",
                                                "definition", "metadata", "sandbox_scope")
                      if category in (left, right)), left or right)
        side = None if left == right else SIDES[0 if left == issue else 1]
        raise ReaderCheckError(issue, side)
    return results


def check_pair(
    clients: tuple[WorkspaceClient, WorkspaceClient],
    *,
    warehouse_id: str,
    group: str,
    tables: tuple[tuple[str, ...], tuple[str, ...]],
    protected: tuple[str, ...],
    domains: tuple[str, str] = ("tools", "tools"),
    witnessed_keys: bool = False,
    expires_at: int | None = None,
    allow_synthetic_names: bool = False,
    restricted_sandbox: bool = False,
    controlled_query: bool = False,
) -> str | None:
    """Check two already identity-bound readers in a dedicated Job process.

    Run both sides together, then join both before starting Ontology or
    returning to the caller for grant cleanup. Only fixed failure codes leave.
    A tools-only scope checks discovery. Distinct named scopes also check
    that the peer cannot list the requested domain.
    """
    previous = logging.root.manager.disable
    stage = "reader"
    visibility = None
    try:
        # SDK debug handlers may already hold stderr. Suppress once around
        # both workers, never independently in racing worker threads.
        logging.disable(max(previous, logging.CRITICAL))
        with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            _validate(clients, warehouse_id, tables, protected, domains, group)
            if (type(allow_synthetic_names) is not bool or
                    (allow_synthetic_names and (witnessed_keys is not True or len(protected) != 1))):
                raise ReaderCheckError("metadata")
            if type(restricted_sandbox) is not bool or type(controlled_query) is not bool or (controlled_query and not restricted_sandbox):
                raise ReaderCheckError("sandbox_scope")
            controls = None
            if restricted_sandbox:
                stage = "sandbox_scope"
                if (allow_synthetic_names or witnessed_keys is not True or len(protected) != 1
                        or any(sorted(c.config.get_scopes()) != sorted(DRIVER_SCOPES) for c in clients)):
                    raise ReaderCheckError(stage)
                # These stay in fresh disposable checks. Never put the other
                # source or the protected reference into a measured trial.
                controls = {c.config.client_id: (tables[i][0], tables[1 - i][0], protected[0])
                            for i, c in enumerate(clients)}
            stage = "access"

            def sql_deadline(wait=0):
                end = time.monotonic() + _SQL_SECONDS + wait
                if expires_at is not None:
                    if type(expires_at) is not int:
                        raise ReaderCheckError("timeout")
                    end = min(end, time.monotonic() + expires_at - time.time())
                return end

            with ThreadPoolExecutor(max_workers=2) as pool:
                # No fixed wait for a ready reader. Keep the full data-check
                # budget after a delay so large inventories still get tested.
                deadline = sql_deadline(sum(_MEMBERSHIP_DELAYS))
                membership = partial(_membership, group=group, warehouse_id=warehouse_id, deadline=deadline)
                _both(pool, membership, clients, None, "execution")
                permissions = partial(_permissions, warehouse_id=warehouse_id, protected=protected, witnessed_keys=witnessed_keys is True,
                                      deadline=min(deadline, sql_deadline()), allow_synthetic_names=allow_synthetic_names,
                                      restricted_sandbox=restricted_sandbox, controlled_query=controlled_query)
                left, right = _both(pool, permissions, clients, tables, "access")
                if allow_synthetic_names:
                    if not left or left != right:
                        raise ReaderCheckError("metadata")
                    visibility = "names_only" if any(any(scope) for scope in left) else "hidden"
                if expires_at is not None and time.time() >= expires_at:
                    raise ReaderCheckError("timeout")
                _both(pool, partial(_ontology, controls=controls, warehouse=warehouse_id if controlled_query else None),
                      clients, domains, "tools")
                if restricted_sandbox:
                    if expires_at is not None and time.time() >= expires_at:
                        raise ReaderCheckError("timeout")
                    visibility = "hidden"
    except ReaderCheckError as exc:
        failure, side = exc.issue, exc.side
    except Exception:
        failure, side = stage, None
    else:
        return visibility
    finally:
        logging.disable(previous)
    # Leave the exception handler first so even __context__ carries no SDK error.
    raise ReaderCheckError(failure, side) from None
