"""Build an operator's review copy of a missing Studio enrollment from metadata only."""

from __future__ import annotations

import re
from dataclasses import dataclass

from databricks.sdk import WorkspaceClient
from databricks.sdk.errors import NotFound, PermissionDenied
from databricks.sdk.service import catalog, sql

from .errors import CliError

# Keep the wire format in sync with cap_harbor.reader_policy.validate_profile.
_ID = r"[1-9][0-9]{0,18}"
_UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
_IDENT = r"[a-z][a-z0-9_]{0,127}"
_STUDY = r"[a-z0-9][a-z0-9_-]{0,63}"
_LABEL = r"[A-Za-z][A-Za-z0-9 _-]{0,47}"
_RESERVED = {"system", "hive_metastore", "samples"}
_DEFAULT_GROUPS = {"users", "account users"}
_ENTITLEMENTS = {"workspace-access", "databricks-sql-access"}
_CONTROLLER = "cap-studio-reader-access"
_INPUT = "Check the missing registration, study, two reader names, distinct catalogs and protected objects."
_TARGET = "Could not match the registration to this workspace, reader controller, warehouse and model."
_IDENTITY = "Check the two dedicated, active service principals, their group memberships and workspace and SQL access."
_INVENTORY = "Could not verify the catalog inventory. Ask the data owner to check metadata visibility."
_ISOLATION = "Reader permissions or ownership exceed the isolated read-only scope. Ask the data owner to review access."
_ACCESS = "Could not verify permission metadata. Have an authorized operator check access before continuing."
_MODEL = "Check the selected model's dedicated group and use readers without existing model execution rights."
METASTORE_BLOCK = (
    "Full reader access cannot isolate metadata while the built-in account users group owns the metastore. "
    "Adding service principals cannot fix this because they inherit the same authority. Ask an administrator "
    "to confirm narrower metastore ownership that excludes both readers, "
    "here or in an isolated metastore. Then recheck reader access."
)
RESTRICTED_SANDBOX_NOTICE = (
    "Each trial Sandbox gets restricted SQL and AI Gateway access only. Studio checks the registered data "
    "boundaries and denies direct catalog API access. For Codex, the managed command proxy allows only this workspace "
    "host, including its private address. The reader accounts can have wider permissions outside the Sandbox."
)
CONTROLLED_QUERY_NOTICE = (
    "Controlled query v1 replaces query.py in both trial environments. Agent commands have no direct SQL or network access. "
    "The same read-only tool queries each reader’s approved objects. Agents can search Ontology but can’t open asset details. "
    "Questions and independent grading stay unchanged."
)
PREPARE_RESTRICTED = (
    "Use eval access STUDY_ID --prepare-readers without --allow-synthetic-names to prepare a restricted Sandbox request "
    "for the protected questions. Registration, access verification and measurement still require separate review."
)
_LIMITED_WARNING = (
    "Catalog inventory completeness is unverified. This proposal covers only visible, verified objects. "
    "Confirm the scope with the data owner before enrollment and check isolation at runtime."
)
_SCHEMA_SELECT_WARNING = (
    "Existing schema SELECT can cover future tables and views. The profile lists only currently verified objects. "
    "An administrator must recheck the inventory and grants before enrollment and launch."
)
_SCHEMA_EXECUTE_WARNING = (
    "Existing schema EXECUTE requires administrator review. Confirm the schema is dedicated to functions, "
    "review present and future functions and their possible side effects, and verify isolation before enrollment. "
    "No function was called or included in the table list."
)


class _Refused(Exception):
    """Only locally defined, display-safe reasons cross the CLI boundary."""


def _require(condition, message):
    if not condition:
        raise _Refused(message)


def _matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def _one(items, message):
    try:
        (item,) = items
    except ValueError:
        raise _Refused(message) from None
    return item


def _inputs(registration, study_id, sides, protected, minutes, expires_at, now):
    _require(
        isinstance(registration, dict)
        and registration.keys() == {"workspace", "warehouse", "suite", "model"}
        and _matches(_ID, registration["workspace"])
        and _matches(r"[a-f0-9]{16}", registration["warehouse"])
        and _matches(_STUDY, study_id),
        _INPUT,
    )
    suite = re.fullmatch(rf"envs/([a-z][a-z0-9-]{{0,31}})/suites/{_STUDY}\.yaml", registration["suite"])
    model = re.fullmatch(
        r"(openai|anthropic)/([A-Za-z0-9_]{1,255})\.cap_gateway\.(coding_astra|coding_default)", registration["model"]
    )
    _require(suite and model and (model[1] == "openai") == (model[3] == "coding_astra"), _TARGET)
    kit = model[2]
    _require(kit.lower() not in _RESERVED, _TARGET)
    _require(
        type(now) in (int, float)
        and now >= 0
        and type(minutes) is int
        and 15 <= minutes <= 240
        and type(expires_at) is int
        and now + minutes * 60 < expires_at <= 2**53 - 1,
        "Choose 15 to 240 minutes and a UTC Unix deadline after the entire access window.",
    )
    used = _RESERVED | {kit.lower()}
    labels = set()
    for side in sides:
        _require(isinstance(side, tuple) and len(side) == 2, _INPUT)
        label, name = side
        _require(
            _matches(_LABEL, label)
            and label.strip() == label
            and label.lower() not in _DEFAULT_GROUPS
            and not label.lower().startswith(("cap-", "app-", "databricks"))
            and label.lower() not in labels
            and _matches(_IDENT, name)
            and name not in used,
            _INPUT,
        )
        labels.add(label.lower())
        used.add(name)
    _require(
        isinstance(protected, list) and 1 <= len(protected) <= 62 and len(set(protected)) == len(protected), _INPUT
    )
    for name in protected:
        _require(_matches(rf"{_IDENT}\.{_IDENT}\.{_IDENT}", name), _INPUT)
        parent, schema, _ = name.split(".")
        _require(parent not in used and schema != "information_schema", _INPUT)
    return kit, suite[1], model[3]


def _controller(ws, kit, target, warehouse):
    # Registration does not independently identify the installed environment.
    # Check the controller's fixed settings and exclude its execution identities.
    item = _one(ws.jobs.list(name=_CONTROLLER), _TARGET)
    _require(type(item.job_id) is int and item.job_id > 0, _TARGET)
    job = ws.jobs.get(job_id=item.job_id)
    _require(
        type(job.job_id) is int
        and job.job_id == item.job_id
        and not job.has_more
        and not job.next_page_token
        and job.settings.name == _CONTROLLER
        and type(job.settings.max_concurrent_runs) is int
        and job.settings.max_concurrent_runs == 1
        and not job.settings.parameters,
        _TARGET,
    )
    task = _one(job.settings.tasks, _TARGET)
    wheel = task.python_wheel_task
    _require(
        task.task_key == "manage"
        and wheel.package_name == "cap_kit_evals"
        and wheel.entry_point == "run"
        and wheel.parameters[0] == "evals/harbor/cap_harbor/reader_controller.py",
        _TARGET,
    )
    args = wheel.parameters[1:]
    flags = dict(zip(args[::2], args[1::2], strict=True))
    _require(
        len(flags) * 2 == len(args)
        and all(_matches(r"--[a-z-]+", key) for key in flags)
        and flags.get("--catalog") == kit
        and flags.get("--env") == target
        and flags.get("--warehouse") == warehouse
        and flags.get("--ci-id") == job.run_as_user_name,
        _TARGET,
    )
    reserved = {flags.get(key) for key in ("--ci-id", "--eval-id", "--trial-id")}
    _require(len(reserved) == 3 and all(_matches(_UUID, value) for value in reserved), _TARGET)
    return reserved


@dataclass(frozen=True)
class _Reader:
    label: str
    catalog: str
    app: str
    identifier: str
    memberships: frozenset[tuple[str, str]]

    @property
    def groups(self):
        return _DEFAULT_GROUPS | {name.lower() for _, name in self.memberships}


def _reader(ws, label, name, reserved):
    match = _one(
        ws.service_principals.list(
            filter=f'displayName eq "{label}"', attributes="id,displayName,applicationId,active"
        ),
        _IDENTITY,
    )
    _require(_matches(_ID, match.id) and match.display_name == label and match.active is True, _IDENTITY)
    sp = ws.service_principals.get(id=match.id)
    _require(
        sp.id == match.id
        and sp.active is True
        and sp.display_name == label
        and _matches(_UUID, sp.application_id)
        and sp.application_id == match.application_id
        and sp.application_id not in reserved
        and not sp.roles,
        _IDENTITY,
    )
    memberships = set()
    access = {item.value for item in sp.entitlements or []}
    for member in sp.groups or []:
        display = member.display
        _require(isinstance(display, str) and display and display.strip() == display, _IDENTITY)
        if display.lower() in _DEFAULT_GROUPS:
            continue
        _require(
            display.lower() not in {"admins", "account admins", "account_admin"}
            and not display.lower().startswith("cap-")
            and _matches(_ID, member.value),
            _IDENTITY,
        )
        group = ws.groups.get(id=member.value)
        _require(
            group.id == member.value
            and group.display_name == display
            and not group.roles
            and not group.groups
            and all(display.lower() != other.lower() for _, other in memberships),
            _IDENTITY,
        )
        # Confirm the account membership and rule out unchecked parent groups.
        account = ws.api_client.do("GET", "/api/2.0/account/scim/v2/Groups/" + member.value)
        _require(
            account["id"] == member.value and account["displayName"] == display
            and not any(account.get(k) for k in ("roles", "groups", "entitlements", "has_more", "next_page_token"))
            and any(m["value"] == sp.id for m in account["members"]),
            _IDENTITY,
        )
        access.update(entry.value for entry in group.entitlements or [])
        memberships.add((member.value, display))
    _require(access == _ENTITLEMENTS, _IDENTITY)
    return _Reader(label, name, sp.application_id, sp.id, frozenset(memberships))


def _warehouse(ws, warehouse, readers):
    record = ws.warehouses.get(id=warehouse)
    _require(record.id == warehouse and record.name == "cap-evals", _TARGET)
    acl = ws.warehouses.get_permissions(warehouse_id=warehouse).access_control_list
    _require(isinstance(acl, list) and acl, _ACCESS)
    present = set()
    for entry in acl:
        names = [s for s in (entry.group_name, entry.user_name, entry.service_principal_name) if s is not None]
        _require(len(names) == 1 and names[0] and names[0] == names[0].strip(), _ACCESS)
        _require(entry.all_permissions and all(p.permission_level is not None for p in entry.all_permissions), _ACCESS)
        if entry.service_principal_name:
            _require(_matches(_UUID, entry.service_principal_name), _ACCESS)
        for reader in readers:
            if entry.user_name or entry.group_name:
                _require(names[0].lower() not in {reader.app, reader.identifier, reader.label.lower()}, _ACCESS)
            if entry.service_principal_name == reader.app or (entry.group_name or "").lower() in reader.groups:
                _require(
                    all(p.permission_level == sql.WarehousePermissionLevel.CAN_USE for p in entry.all_permissions),
                    _ISOLATION,
                )
                present.add(reader.app)
    return len(readers) - len(present)


def _uc_rows(ws, path, field, problem, **query):
    # Generated iterators hide the page envelope. Check truncation, errors
    # and cursor progress before accepting even an apparently empty page.
    tokens = set()
    while True:
        try:
            data = ws.api_client.do("GET", f"/api/2.1/unity-catalog/{path}", query={"max_results": 0, **query})
        except NotFound:
            # A missing continuation is an incomplete read, never an absent principal.
            if tokens:
                raise _Refused(problem) from None
            raise
        _require(isinstance(data, dict) and data.keys() <= {field, "next_page_token"}, problem)
        entries = data.get(field, [])
        _require(isinstance(entries, list) and all(isinstance(row, dict) for row in entries), problem)
        yield from entries
        if "next_page_token" not in data:
            return
        token = data["next_page_token"]
        _require(isinstance(token, str) and token and token not in tokens, problem)
        tokens.add(token)
        query["page_token"] = token


def _privileges(ws, kind, name, principal, groups=(), *, direct=False, schema_select=False):
    # The 0.168.0 SDK drops unknown members of a repeated Privilege enum.
    # Keep the wire names, as in reader_grants._uc, including on later pages.
    endpoint = "permissions" if direct else "effective-permissions"
    path = f"{endpoint}/{kind}/{name}"
    seen, rights = set(), set()
    for entry in _uc_rows(ws, path, "privilege_assignments", _ACCESS, principal=principal):
        source = entry["principal"]
        # The metastore endpoints may include the built-in account grant
        # even with a principal filter. Count its privileges on both reads.
        universal = kind == "metastore" and source == "account users"
        _require(source == principal or universal or (not direct and source.lower() in groups), _ACCESS)
        items = entry["privileges"]
        _require(source.lower() not in seen and isinstance(items, list) and items, _ACCESS)
        seen.add(source.lower())
        for item in items:
            value = item if direct else item["privilege"]
            _require(isinstance(value, str) and value, _ACCESS)
            if not direct and ("inherited_from_name" in item or "inherited_from_type" in item):
                _require(
                    schema_select
                    and kind == "table"
                    and value == "SELECT"
                    and item.get("inherited_from_type") == "SCHEMA"
                    and item.get("inherited_from_name") == name.rsplit(".", 1)[0],
                    _ISOLATION,
                )
            rights.add(value)
    return rights


def _data_rights(ws, readers, kind, name, *, schema_select=False):
    # The opposite reader must have no permission even on a parent.
    owner = name.partition(".")[0]
    result = set()
    shared = readers[0].groups & readers[1].groups
    for reader in readers:
        rights = _privileges(ws, kind, name, reader.app, reader.groups - shared, schema_select=schema_select)
        _require(not rights or reader.catalog == owner, _ISOLATION)
        result.update(rights)
    return result


def _check_owner(owner, readers):
    _require(isinstance(owner, str) and owner and owner == owner.strip(), _INVENTORY)
    for reader in readers:
        _require(owner.lower() not in {reader.app, reader.identifier, reader.label.lower(), *reader.groups}, _ISOLATION)


def _metastore_grants(ws, metastore, principal, groups=()):
    effective = _privileges(ws, "metastore", metastore, principal, groups)
    direct = _privileges(ws, "metastore", metastore, principal, direct=True)
    _require(direct <= effective <= {"USE_MARKETPLACE_ASSETS"}, _ISOLATION)


def _metastore_rights(ws, store, readers, model_group, *, broad):
    if store.owner is not None and not broad:
        _check_owner(store.owner, readers)
        _require(store.owner.lower() != model_group.lower(), _ISOLATION)
    # Filtered reader results can omit group grants. Use exact account names
    # for UC, excluding the workspace-only "users" group.
    groups = {"account users"}
    for reader in readers:
        _metastore_grants(ws, store.metastore_id, reader.app, reader.groups)
        groups.update(name for _, name in reader.memberships)
    for name in sorted(groups):
        _metastore_grants(ws, store.metastore_id, name)


def _object(info, name, metastore, readers, *, limited=False):
    parts = name.split(".")
    _require(
        info.name == parts[-1]
        and info.metastore_id == metastore
        and (info.browse_only is False or info.browse_only is None or (limited and info.browse_only is True))
        and (info.full_name == name or (len(parts) == 1 and info.full_name is None)),
        _INVENTORY,
    )
    _check_owner(info.owner, readers)
    if len(parts) == 1:
        _require(info.catalog_type == catalog.CatalogType.MANAGED_CATALOG, _INVENTORY)
        return
    _require(info.catalog_name == parts[0], _INVENTORY)
    if len(parts) == 2:
        _require(_matches(_UUID, info.schema_id), _INVENTORY)
        return
    _require(
        info.schema_name == parts[1]
        and _matches(_UUID, info.table_id)
        and info.deleted_at is None
        and info.table_type
        in {
            catalog.TableType.MANAGED,
            catalog.TableType.EXTERNAL,
            catalog.TableType.VIEW,
            catalog.TableType.METRIC_VIEW,
            catalog.TableType.MATERIALIZED_VIEW,
            catalog.TableType.STREAMING_TABLE,
            catalog.TableType.MANAGED_SHALLOW_CLONE,
            catalog.TableType.EXTERNAL_SHALLOW_CLONE,
        },
        _INVENTORY,
    )


def _objects(ws, name, metastore, readers, limited):
    # Include BROWSE-only entries to detect incomplete visibility.
    schemas, tables = {}, {}
    for row in _uc_rows(ws, "schemas", "schemas", _INVENTORY, catalog_name=name, include_browse=True):
        schema = catalog.SchemaInfo.from_dict(row)
        _require(_matches(_IDENT, schema.name) and schema.catalog_name == name, _INVENTORY)
        if schema.name == "information_schema":
            continue
        parent = f"{name}.{schema.name}"
        _object(schema, parent, metastore, readers, limited=limited)
        _require(parent not in schemas, _INVENTORY)
        schemas[parent] = schema.schema_id
        for entry in _uc_rows(
            ws,
            "tables",
            "tables",
            _INVENTORY,
            catalog_name=name,
            schema_name=schema.name,
            include_browse=True,
            omit_columns=True,
            omit_properties=True,
        ):
            table = catalog.TableInfo.from_dict(entry)
            _require(_matches(_IDENT, table.name), _INVENTORY)
            full = f"{parent}.{table.name}"
            _object(table, full, metastore, readers, limited=limited)
            _require(full not in tables, _INVENTORY)
            tables[full] = (table.table_id, table.table_type)
    _require(
        len(set(schemas.values())) == len(schemas) and len({v[0] for v in tables.values()}) == len(tables), _INVENTORY
    )
    return schemas, tables


def _side(ws, reader, readers, operator, store, identities, scope):
    name = reader.catalog
    groups = {g.display.lower() for g in operator.groups or [] if g.display}
    admin = "admins" in groups
    info = ws.catalogs.get(name=name, include_browse=admin)
    # Workspace administrators can prepare a proposal from the metadata they
    # can verify. Their workspace role doesn't establish UC-wide visibility.
    owners = (groups - _DEFAULT_GROUPS) | {operator.user_name.lower()}
    owns = (info.owner or "").lower() in owners or (store.owner or "").lower() in owners
    limited = admin and not owns
    _object(info, name, store.metastore_id, readers, limited=limited)
    if not owns and not limited:
        visibility = _privileges(ws, "catalog", name, operator.user_name, groups)
        _require(
            visibility & {"BROWSE", "ALL_PRIVILEGES"} or {"USE_CATALOG", "USE_SCHEMA", "SELECT"} <= visibility,
            _INVENTORY,
        )
    _require(_data_rights(ws, readers, "catalog", name) == {"USE_CATALOG"}, _ISOLATION)
    schemas, tables = _objects(ws, name, store.metastore_id, readers, limited)
    table_ids = {table_id for table_id, _ in tables.values()}
    _require(identities.isdisjoint(table_ids), _INVENTORY)
    identities.update(table_ids)
    parents = {full.rsplit(".", 1)[0] for full in tables}
    usable, readable = set(), set()
    for parent in schemas:
        rights = _data_rights(ws, readers, "schema", parent)
        if not rights:
            continue
        _require(rights in ({"USE_SCHEMA"}, {"USE_SCHEMA", "SELECT"}, {"USE_SCHEMA", "EXECUTE"}), _ISOLATION)
        if "EXECUTE" in rights:
            # No visible tables is necessary but cannot prove a function is
            # safe or that the schema contains only functions. Require review.
            _require(parent not in parents, _ISOLATION)
            scope["execute"] += 1
            continue
        usable.add(parent)
        if "SELECT" in rights:
            readable.add(parent)
    scope["select"] += len(readable)
    selected = []
    for full in sorted(tables):
        parent = full.rsplit(".", 1)[0]
        rights = _data_rights(ws, readers, "table", full, schema_select=parent in readable)
        # Still require a positive effective read on every listed object.
        _require(rights <= {"SELECT"} and (parent not in readable or rights), _ISOLATION)
        if rights:
            _require(parent in usable, _ACCESS)
            selected.append(full)
            if parent in readable:
                scope["objectsInSelectSchemas"] += 1
    _require(selected, "Each reader needs verified SELECT on at least one object and access to its parents.")
    _require(_objects(ws, name, store.metastore_id, readers, limited) == (schemas, tables), _INVENTORY)
    spec = {"label": reader.label, "application_id": reader.app, "domain": "tools", "tables": selected}
    return spec, limited


def _protected(ws, protected, metastore, readers, identities, *, grading):
    # Check only the operator-specified protected objects and their parents.
    for name in sorted({s.split(".")[0] for s in protected}):
        _object(ws.catalogs.get(name=name), name, metastore, readers)
        _require(not _data_rights(ws, readers, "catalog", name), _ISOLATION)
    for name in sorted({s.rsplit(".", 1)[0] for s in protected}):
        _object(ws.schemas.get(full_name=name), name, metastore, readers)
        _require(not _data_rights(ws, readers, "schema", name), _ISOLATION)
    for name in protected:
        info = ws.tables.get(full_name=name)
        _object(info, name, metastore, readers)
        _require(info.table_id not in identities, _INVENTORY)
        identities.add(info.table_id)
        _require(not _data_rights(ws, readers, "table", name), _ISOLATION)
        if grading:
            # Validate and pin the same table whose rights we just reviewed.
            columns = {c.name: c.type_text.lower() for c in info.columns or () if c.type_text}
            _require(info.table_type == catalog.TableType.MANAGED
                     and info.data_source_format == catalog.DataSourceFormat.DELTA
                     and info.table_id.strip("0-") and len(info.columns or ()) == 4
                     and columns == {"question_id": "string", "answer": "string", "unit": "string", "prec": "int"},
                     "Use a managed Delta reference with question_id, answer, unit (strings) and prec (integer).")
            return {"table_id": info.table_id}


def _confirm_missing_group(ws, name):
    page = ws.api_client.do(
        "GET",
        "/api/2.0/account/scim/v2/Groups",
        query={"filter": f'displayName eq "{name}"', "attributes": "id,displayName"},
    )
    _require(
        isinstance(page, dict)
        and page.keys() <= {"totalResults", "Resources", "schemas", "startIndex", "itemsPerPage"}
        and type(page.get("totalResults")) is int
        and page["totalResults"] == 0
        and page.get("Resources", []) == []
        and all(type(page[k]) is int and page[k] >= 0 for k in ("startIndex", "itemsPerPage") if k in page)
        and ("schemas" not in page or page["schemas"] == ["urn:ietf:params:scim:api:messages:2.0:ListResponse"]),
        _ACCESS,
    )


def _execution(ws, registration, kit, model_group, service, metastore, readers):
    warehouse = _warehouse(ws, registration["warehouse"], readers)
    gateway = f"{kit}.cap_gateway"
    model = f"{gateway}.{service}"
    _object(ws.catalogs.get(name=kit), kit, metastore, readers)
    _object(ws.schemas.get(full_name=gateway), gateway, metastore, readers)
    resource = f"model-services/{model}"
    record = ws.ai_gateway.get_model_service(name=resource)
    _require(record.name == resource and record.metastore_id == metastore, _TARGET)
    _check_owner(record.effective_owner, readers)
    needed = {"warehouse": warehouse, "catalog": 0, "schema": 0}
    for reader in readers:
        for kind, name, use in (("catalog", kit, "USE_CATALOG"), ("schema", gateway, "USE_SCHEMA")):
            have = _privileges(ws, kind, name, reader.app, reader.groups)
            _require(have <= {use}, _ISOLATION)
            if not have:
                _require(not _privileges(ws, kind, name, reader.app, direct=True), _ACCESS)
                needed[kind] += 1
        effective = _privileges(ws, "model_service", model, reader.app, reader.groups)
        direct = _privileges(ws, "model_service", model, reader.app, direct=True)
        _require(direct <= effective <= {"READ_METADATA"}, _MODEL)
    missing = False
    try:
        binding = _privileges(ws, "model_service", model, model_group, direct=True)
    except NotFound:
        # UC can report a missing principal or a missing service. Only the
        # dedicated group may be absent in a first-time operator proposal.
        _confirm_missing_group(ws, model_group)
        _require(ws.ai_gateway.get_model_service(name=resource) == record, _TARGET)
        missing = True
        binding = set()
    else:
        _metastore_grants(ws, metastore, model_group)
    _require(binding <= {"EXECUTE"}, _MODEL)
    return {
        "state": "needs_setup",
        "enrollment": "missing",
        "temporaryGrants": needed,
        "temporaryModelGroupMemberships": 2,
        # A group grant alone cannot certify the installed kit opt-in, agent
        # publication or kill switch. Studio and the controller enforce these.
        "modelGroupExecute": bool(binding),
        **({"modelGroupMissing": True} if missing else {}),
        "modelOptIn": "verify" if binding else "required",
    }


def build_reader_plan(
    ws: WorkspaceClient,
    registration: dict,
    study_id: str,
    current: tuple[str, str],
    modeled: tuple[str, str],
    protected: list[str],
    *,
    minutes: int,
    expires_at: int,
    now: int | float,
    protected_grading: bool = False,
    restricted_sandbox: bool | None = None,
    controlled_query: bool | None = None,
) -> tuple[dict, dict]:
    """Return a private v1 review profile and a separate aggregate readiness report.

    The caller verifies the human, study revision and missing-registration response.
    No profile is installed, no access is approved and no SQL or inference runs.
    """
    try:
        sides = current, modeled
        kit, target, service = _inputs(registration, study_id, sides, protected, minutes, expires_at, now)
        _require(type(protected_grading) is bool and (not protected_grading or len(protected) == 1),
                 "Select one managed reference table for protected scoring.")
        _require(restricted_sandbox is None or (restricted_sandbox is True and protected_grading), _INPUT)
        _require(controlled_query is None or (
            controlled_query is True and restricted_sandbox is True and service == "coding_astra"
        ), _INPUT)
        workspace, warehouse = registration["workspace"], registration["warehouse"]
        _require(str(ws.get_workspace_id()) == workspace, _TARGET)
        operator = ws.current_user.me()
        _require(operator.active is True and _matches(r"[^@\s]+@[^@\s]+", operator.user_name), _TARGET)
        assignment = ws.metastores.current()
        store = ws.metastores.summary()
        _require(
            str(assignment.workspace_id) == workspace
            and _matches(_UUID, store.metastore_id)
            and assignment.metastore_id == store.metastore_id,
            _TARGET,
        )
        # Only the explicit restricted profile can proceed to a live Sandbox
        # check under broad ownership. Never infer isolation from this flag.
        broad = False
        if store.owner is not None:
            _require(isinstance(store.owner, str) and store.owner.strip(), _INVENTORY)
            broad = store.owner.strip().lower() == "account users"
            if broad:
                _require(restricted_sandbox is True, PREPARE_RESTRICTED if protected_grading else METASTORE_BLOCK)
                if service == "coding_astra":
                    controlled_query = True
            else:
                _require(store.owner == store.owner.strip() and store.owner.isprintable(), _INVENTORY)
        reserved = _controller(ws, kit, target, warehouse)
        readers = [_reader(ws, label, name, reserved) for label, name in sides]
        _require(len({r.app for r in readers}) == len({r.identifier for r in readers}) == 2, _IDENTITY)
        model_group = f"cap-study-model-{workspace}-{target}-{service}"
        _metastore_rights(ws, store, readers, model_group, broad=broad)
        report = _execution(ws, registration, kit, model_group, service, store.metastore_id, readers)
        identities = set()
        grading = _protected(ws, protected, store.metastore_id, readers, identities, grading=protected_grading)
        if grading:
            report["graderAccess"] = (
                "After approval the controller adds only missing parent usage and SELECT on this one table to cap-eval. "
                "Neither reader receives it. Cleanup removes the added access."
            )
        if broad:
            report["broadMetastoreOwner"] = True
        scope = {"select": 0, "execute": 0, "objectsInSelectSchemas": 0}
        results = [_side(ws, reader, readers, operator, store, identities, scope) for reader in readers]
        specs = [spec for spec, _ in results]
        limited = any(partial for _, partial in results)
        warnings = []
        if limited:
            warnings.append(_LIMITED_WARNING)
        if scope["select"] or scope["execute"]:
            report.update(schemaGrants=scope, administratorReviewRequired=True, futureObjectReviewRequired=True)
        if scope["select"]:
            warnings.append(_SCHEMA_SELECT_WARNING)
        if scope["execute"]:
            warnings.append(_SCHEMA_EXECUTE_WARNING)
        counts = {"current": len(specs[0]["tables"]), "modeled": len(specs[1]["tables"]), "protected": len(protected)}
        _require(sum(counts.values()) <= 64, "Choose at most 64 objects across both readers and the protected list.")
        # A name may be reassigned, or a role added, during a long inventory.
        _require(readers == [_reader(ws, label, name, reserved) for label, name in sides], _IDENTITY)
        profile = {
            "version": 1,
            "workspace_id": workspace,
            "warehouse_id": warehouse,
            "study_id": study_id,
            "suite": registration["suite"],
            "model": registration["model"],
            "expires_at": expires_at,
            "minutes": minutes,
            "readers": specs,
            "protected": sorted(protected),
            **({"grading": grading} if grading else {}),
            **({"restricted_sandbox": True} if restricted_sandbox else {}),
            **({"controlled_query": True} if controlled_query else {}),
        }
        return profile, {
            **report,
            "objects": counts,
            "inventoryScope": "visible_verified_objects",
            "inventoryComplete": not limited,
            "runtimeCheckRequired": True,
            "warnings": warnings,
        }
    except _Refused as error:
        raise CliError(str(error)) from None
    except PermissionDenied:
        raise CliError(
            "The operator lacks permission to inspect required metadata. Ask an administrator to verify access."
        ) from None
    except Exception:
        raise CliError(
            "Could not verify reader metadata. Check the workspace, controller and catalog visibility."
        ) from None
