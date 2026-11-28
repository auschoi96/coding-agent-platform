"""Approvals, PR-2b-1 (docs/plan.md M17, "PR-2b's design"; spike S-D, docs/evidence/m17-spikes.md): what cap-deploy's apply mode
checks, as cap-ci, before any stage writes. The table is Terraform's `cap_obs.change_approvals_v1` (2b-1b, change_approvals.tf): append-only,
row tracking on, its Delta log kept 3650 days. An approval is one row an approver inserts as themselves, bound to the change, the base
and tree it moves between and the plan envelope's hash. Its author is never a column: it's the Delta history's userId for the row's
commit (`_metadata.row_commit_version`), which must be a person (SCIM Users), a direct member of the environment's approvers group,
and no more than 24 h old.

The checks are pure functions over what cap-ci read (the readers below). Each returns the problems it found, in words an admin can
act on; [] means it passed. Nothing here writes.

The history rule (S-D's rule 3, as the owner refined it): version 0 is the table's creation, whatever its operation, and every later
commit is either an append (WRITE, mode Append) or maintenance this kit has seen the platform write, keyed on the operation and its
parameter names, never on who ran it. The list is dev's real history (2026-11-28, cap_evals' three append-only tables, read as cap-ci;
docs/evidence/m17-cap-deploy.md, "PR-2b-1"):
- OPTIMIZE (auto, batchId, clusterBy, predicate, zOrderBy): auto compaction after an append, run as the writer, or a manual one (the
  spike); either keeps each row's commit version, proved on the spike;
- COMPUTE STATS (buildFromFooter, incremental, predicate): predictive optimization's statistics;
- SET TBLPROPERTIES of delta.workloadBasedColumns.deltaFileStatistics alone: predictive optimization's, just before its statistics;
- VACUUM START (defaultRetentionMillis, retentionCheckEnabled) and VACUUM END (status): harness-sandbox-test's VACUUM spike
  (2026-11-28), a plain VACUUM on a table with these properties, which writes both even when it deletes nothing. VACUUM deletes only
  data files the latest version doesn't use, after the retention; it never rewrites a row or touches the log, and the checks read the
  log and the version the history just named, so it can't move an approval. A VACUUM with RETAIN adds specifiedRetentionMillis, which
  is refused until seen.
Anything else is refused: RESTORE, CLONE, DELETE, UPDATE, MERGE, TRUNCATE, a later CREATE OR REPLACE, ADD or CHANGE COLUMN (a schema
change is a new _vN table), any other SET TBLPROPERTIES, protocol upgrades, and maintenance not yet seen (predictive optimization's
own VACUUM and CLUSTER BY). A refusal names the commit, so a release can add what the platform turns out to write.
"""
from __future__ import annotations

import json
import re
import time
from datetime import datetime, timedelta, timezone

TABLE = "cap_obs.change_approvals_v1"
APPROVAL_HOURS = 24
FUTURE_SECONDS = 300  # a commit this far ahead of cap-deploy's clock is clock skew; further is refused
LOG_RETENTION_DAYS = 3650
BOUND = ("change_id", "env", "base_release", "base_inputs", "tree_release", "tree_inputs", "envelope_sha256")
# autoCompact off (the owner, 2026-11-28): fewer rewrites, so fewer removed files and an idle VACUUM, and no OPTIMIZE after each
# approval as background compaction reaches warehouse INSERTs. Its OPTIMIZE has names already allowed; what's left is predictive
# optimization's own maintenance, whose shape isn't seen yet. On a table of a few rows it costs nothing.
REQUIRED = {"delta.appendOnly": "true", "delta.enableRowTracking": "true", "delta.autoOptimize.autoCompact": "false"}
SUSPENDED = "delta.rowTrackingSuspended"
RETENTION = "delta.logRetentionDuration"
TABLE_ID = "io.unitycatalog.tableId"
MAINTENANCE = {
    "OPTIMIZE": frozenset({"auto", "batchId", "clusterBy", "predicate", "zOrderBy"}),
    "COMPUTE STATS": frozenset({"buildFromFooter", "incremental", "predicate"}),
    "VACUUM START": frozenset({"defaultRetentionMillis", "retentionCheckEnabled"}),
    "VACUUM END": frozenset({"status"}),
}
STATS_PROPERTY = "delta.workloadBasedColumns.deltaFileStatistics"
INTERVAL = re.compile(r"(?i)\s*(?:interval\s+)?([0-9]{1,9})\s+(week|day|hour)s?\s*")
UNIT_DAYS = {"week": 7, "day": 1, "hour": 1 / 24}
CATALOG = re.compile(r"[A-Za-z0-9_]+")


def retention_days(value: str | None) -> float | None:
    """delta.logRetentionDuration in days, for the forms Delta writes (`interval 3650 days`); None for anything else."""
    found = INTERVAL.fullmatch(value or "")
    return int(found[1]) * UNIT_DAYS[found[2].lower()] if found else None


def table_problems(table_id: str | None, properties: dict, pinned: str) -> list[str]:
    """The table cap-deploy reads is the one the install pinned, and still append-only, row-tracked, not auto-compacted and keeping
    its log: `table_id` is Unity Catalog's, `properties` DESCRIBE DETAIL's (Delta's own, which carry Unity Catalog's ID too)."""
    found = []
    if table_id != pinned:
        found.append(f"{TABLE} is table {table_id}, and the install pinned {pinned}: it was dropped and made again, so its history "
                     "can't vouch for any approval")
    if properties.get(TABLE_ID) not in (None, pinned):
        found.append(f"{TABLE}'s Delta log names table {properties.get(TABLE_ID)}, and the install pinned {pinned}")
    for key, wanted in REQUIRED.items():
        if properties.get(key) != wanted:
            found.append(f"{TABLE} has {key} = {properties.get(key)!r}, not {wanted!r}")
    if SUSPENDED in properties:
        found.append(f"{TABLE} has {SUSPENDED} set ({properties[SUSPENDED]!r}): rows written while it's set can't name their commit")
    days = retention_days(properties.get(RETENTION))
    if days is None or days < LOG_RETENTION_DAYS:
        found.append(f"{TABLE} has {RETENTION} = {properties.get(RETENTION)!r}, not at least 'interval {LOG_RETENTION_DAYS} days': "
                     "its history wouldn't reach back to every approval")
    return found


def parameters(entry: dict) -> dict:
    raw = entry.get("operationParameters")
    if isinstance(raw, dict):
        return raw
    try:
        found = json.loads(raw) if raw else {}
    except ValueError:
        return {"": "unreadable"}
    return found if isinstance(found, dict) else {"": "unreadable"}


def allowed(entry: dict) -> bool:
    """A commit after version 0 that's an append or seen maintenance (the module's list)."""
    operation, params = entry.get("operation"), parameters(entry)
    if operation == "WRITE":
        return params.get("mode") == "Append"
    if operation in MAINTENANCE:
        return frozenset(params) == MAINTENANCE[operation]
    if operation == "SET TBLPROPERTIES" and set(params) == {"properties"}:
        try:
            changed = json.loads(params["properties"])
        except (TypeError, ValueError):
            return False
        return isinstance(changed, dict) and set(changed) == {STATS_PROPERTY}
    return False


def history_problems(history: list[dict], pinned: str) -> list[str]:
    """DESCRIBE HISTORY's rows: every version from 0 up, none missing, version 0 the creation (naming the pinned table when its
    properties say), and every later commit allowed."""
    try:
        versions = sorted(int(e["version"]) for e in history)
    except (KeyError, TypeError, ValueError):
        return [f"{TABLE}'s history has a commit without a readable version"]
    if not versions:
        return [f"{TABLE} has no history"]
    if versions[0] != 0:
        return [f"{TABLE}'s history starts at version {versions[0]}, not 0: its log was cleaned up, so {RETENTION} was shorter than "
                f"{LOG_RETENTION_DAYS} days at some point, and approvals can't be checked against it"]
    if versions != list(range(len(versions))):
        return [f"{TABLE}'s history skips or repeats versions (it has {len(versions)} commits up to version {versions[-1]})"]
    found = []
    for entry in sorted(history, key=lambda e: int(e["version"])):
        version = int(entry["version"])
        if version == 0:
            try:
                created = json.loads(parameters(entry).get("properties") or "{}")
            except (TypeError, ValueError):
                created = {}
            if isinstance(created, dict) and created.get(TABLE_ID) not in (None, pinned):
                found.append(f"{TABLE}'s version 0 created table {created.get(TABLE_ID)}, not the pinned {pinned}")
        elif not allowed(entry):
            found.append(f"{TABLE}'s version {version} is {entry.get('operation')!r} with parameters "
                         f"{sorted(parameters(entry))}, by {entry.get('userName')}: only appends and seen maintenance may follow the "
                         "creation")
    return found


def instant(text: str | None) -> datetime | None:
    """A commit's time, which the Statement API gives with its zone (dev: `2026-11-28T05:12:12.000Z`). One without a zone is
    unreadable, never assumed UTC: in a session zone ahead of UTC that would keep an approval alive too long."""
    try:
        found = datetime.fromisoformat(str(text).replace(" ", "T"))
    except ValueError:
        return None
    return found if found.tzinfo else None


def is_direct_user(members: list[dict], user_id: str) -> bool:
    """A direct member of type Users (SCIM's `$ref`), never a group whose members could widen it, and never a service principal."""
    return any(str(m.get("value")) == user_id and str(m.get("$ref") or "").startswith("Users/") for m in members or [])


def approval(rows: list[dict], expected: dict, history: list[dict], users: dict, members: list[dict],
             now: datetime) -> tuple[dict | None, list[str]]:
    """The approval for `expected` (its BOUND values), from the table's rows for that change and environment: the first row, newest
    commit first, whose values all match and whose commit is an append less than 24 h old by a person who's a direct member of the
    approvers group. `users` maps a history userId to its SCIM Users record, or None when it isn't one (a service principal).
    Without one, the problems say why each candidate didn't count."""
    by_version = {int(e["version"]): e for e in history}
    found = []
    matching = [r for r in rows if all(str(r.get(k)) == str(expected[k]) for k in BOUND)]
    for row in rows:
        if row not in matching:
            differs = [k for k in BOUND if str(row.get(k)) != str(expected[k])]
            found.append(f"an approval of {row.get('change_id')} differs in {', '.join(differs)}: it approved another plan")
    if not rows:
        found.append(f"no approval of {expected['change_id']} for {expected['env']} in {TABLE}")
    for row in sorted(matching, key=lambda r: -(commit_of(r) if commit_of(r) is not None else -1)):
        why = row_problems(row, by_version, users, members, now)
        if not why:
            entry = by_version[int(row["row_commit_version"])]
            at = instant(entry.get("timestamp"))
            return {"change_id": row["change_id"], "version": int(row["row_commit_version"]), "approver": entry.get("userName"),
                    "approved_at": at.isoformat(), "expires_at": (at + timedelta(hours=APPROVAL_HOURS)).isoformat()}, []
        found.extend(why)
    return None, found


def commit_of(row: dict) -> int | None:
    """The row's `_metadata.row_commit_version`, or None when it has none."""
    value = str(row.get("row_commit_version") if row.get("row_commit_version") is not None else "")
    return int(value) if value.isdigit() else None


def row_problems(row: dict, by_version: dict, users: dict, members: list[dict], now: datetime) -> list[str]:
    version = commit_of(row)
    if version is None:
        return [f"an approval of {row.get('change_id')} has no row commit version: row tracking wasn't on when it was written"]
    entry = by_version.get(version)
    if entry is None:
        return [f"an approval of {row.get('change_id')} names commit {version}, which isn't in {TABLE}'s history"]
    if entry.get("operation") != "WRITE" or not allowed(entry):
        return [f"an approval of {row.get('change_id')} names commit {version}, a {entry.get('operation')!r}, not the append that "
                "wrote it: its author can't be read"]
    user_id, name = str(entry.get("userId") or ""), entry.get("userName")
    user = users.get(user_id)
    if not user:
        return [f"the approval of {row.get('change_id')} at commit {version} was written by {name}, who isn't a person (SCIM Users): "
                "a service principal, cap-ci included, can't approve"]
    if user.get("userName") != name:
        return [f"the approval of {row.get('change_id')} at commit {version}: history names {name}, and SCIM user {user_id} is "
                f"{user.get('userName')}"]
    found = []
    if user.get("active") is False:
        found.append(f"the approval of {row.get('change_id')} at commit {version} is by {name}, who is deactivated")
    if not is_direct_user(members, user_id):
        found.append(f"the approval of {row.get('change_id')} at commit {version} is by {name}, who isn't a direct member of the "
                     "approvers group now")
    at = instant(entry.get("timestamp"))
    if at is None:
        found.append(f"commit {version}'s time {entry.get('timestamp')!r} can't be read")
    elif at > now + timedelta(seconds=FUTURE_SECONDS):
        found.append(f"commit {version} is dated {at.isoformat()}, after now ({now.isoformat()})")
    elif now - at > timedelta(hours=APPROVAL_HOURS):
        found.append(f"the approval of {row.get('change_id')} at commit {version} was given {at.isoformat()} and expired after "
                     f"{APPROVAL_HOURS} h: plan again and approve that plan")
    return found


# ---- cap-ci's reads ----

def table_name(catalog: str) -> str:
    if not CATALOG.fullmatch(catalog or ""):
        raise ValueError(f"the catalog {catalog!r} isn't a plain name")
    return f"`{catalog}`.cap_obs.change_approvals_v1"


def sql(client, warehouse: str, statement: str, params: dict | None = None, clock=time.monotonic, sleep=time.sleep) -> list[dict]:
    """One statement on the warehouse through the Statement API, its values as named parameters, waited for: its rows as dicts by
    column name, every chunk. A statement that doesn't succeed raises RuntimeError with its state only (an error's text can quote
    the statement)."""
    reply = client.api_client.do("POST", "/api/2.0/sql/statements", body={
        "warehouse_id": warehouse, "statement": statement, "wait_timeout": "50s", "on_wait_timeout": "CONTINUE",
        "format": "JSON_ARRAY", "disposition": "INLINE",
        "parameters": [{"name": k, "value": v, "type": "STRING"} for k, v in (params or {}).items()]}) or {}
    deadline = clock() + 360
    while (reply.get("status") or {}).get("state") in ("PENDING", "RUNNING") and clock() < deadline:
        sleep(5)
        reply = client.api_client.do("GET", f"/api/2.0/sql/statements/{reply['statement_id']}") or {}
    state = (reply.get("status") or {}).get("state")
    if state != "SUCCEEDED":
        if state in ("PENDING", "RUNNING"):
            client.api_client.do("POST", f"/api/2.0/sql/statements/{reply['statement_id']}/cancel")
        raise RuntimeError(f"a statement on warehouse {warehouse} ended {state}")
    columns = [c["name"] for c in ((reply.get("manifest") or {}).get("schema") or {}).get("columns") or []]
    result = reply.get("result") or {}
    rows = list(result.get("data_array") or [])
    while result.get("next_chunk_index") is not None:
        result = client.api_client.do(
            "GET", f"/api/2.0/sql/statements/{reply['statement_id']}/result/chunks/{result['next_chunk_index']}") or {}
        rows.extend(result.get("data_array") or [])
    return [dict(zip(columns, r)) for r in rows]


def read_table(client, warehouse: str, catalog: str) -> tuple[str | None, dict, list[dict]]:
    """Unity Catalog's table ID, DESCRIBE DETAIL's properties and DESCRIBE HISTORY's commits."""
    name = table_name(catalog)
    table_id = read_table_id(client, catalog)
    detail = sql(client, warehouse, f"DESCRIBE DETAIL {name}")
    raw = detail[0].get("properties") if detail else None
    properties = json.loads(raw) if isinstance(raw, str) else (raw or {})
    return table_id, properties, sql(client, warehouse, f"DESCRIBE HISTORY {name}")


def read_rows(client, warehouse: str, catalog: str, change_id: str, env: str, version: int) -> list[dict]:
    """This change's approvals for this environment, each with the commit that wrote it, as of the history's last version: rows
    committed after the history was read can't be paired with it."""
    return sql(client, warehouse, f"SELECT {', '.join(BOUND)}, _metadata.row_commit_version AS row_commit_version FROM "
                                  f"{table_name(catalog)} VERSION AS OF {int(version)} WHERE change_id = :change_id AND env = :env",
               {"change_id": change_id, "env": env})


def read_table_id(client, catalog: str) -> str | None:
    table_name(catalog)
    return (client.api_client.do("GET", f"/api/2.1/unity-catalog/tables/{catalog}.{TABLE}") or {}).get("table_id")


EXTERNAL_USE = "EXTERNAL_USE_SCHEMA"
PAGES = 1000  # effective-permissions pages read at most: a reply that keeps naming a next page past this is refused


def external_writers(client, catalog: str) -> list[str]:
    """Who holds EXTERNAL_USE_SCHEMA on <catalog>.cap_obs, by its effective permissions (the catalog's grants and groups count; every
    grantee, one page after another): sorted, the principals only. External engines' credentials can write the approvals table's
    storage directly, and an approval's author is read from the table's Delta history, which such a writer could forge (the owner's
    decision, 2026-11-28). ALL_PRIVILEGES doesn't include it, so it's named. Anyone with direct access to the catalog's storage (a
    metastore or storage-credential admin) can still forge the history: that's the trust root, and no read here can narrow it."""
    table_name(catalog)
    schema, holders, token = f"{catalog}.{TABLE.split('.')[0]}", set(), None
    for _ in range(PAGES):
        reply = client.api_client.do("GET", f"/api/2.1/unity-catalog/effective-permissions/schema/{schema}",
                                     query={"max_results": 0, **({"page_token": token} if token else {})}) or {}
        holders |= {str(a.get("principal")) for a in reply.get("privilege_assignments") or []
                    if any(p.get("privilege") == EXTERNAL_USE for p in a.get("privileges") or [])}
        token = reply.get("next_page_token")
        if not token:
            return sorted(holders)
    raise RuntimeError(f"{schema}'s effective permissions named a next page after {PAGES} pages")


def read_user(client, user_id: str) -> dict | None:
    """The SCIM Users record for a history userId, or None when there's none: a service principal's ID isn't a user's (S-D, P8)."""
    from databricks.sdk.errors import NotFound

    if not re.fullmatch(r"[0-9]{1,30}", user_id or ""):
        return None
    try:
        return client.api_client.do("GET", f"/api/2.0/preview/scim/v2/Users/{user_id}") or None
    except NotFound:
        return None


def read_members(client, group_id: str) -> list[dict]:
    """The approvers group's direct members, read by the ID the bootstrap recorded, never by name: an account group, through the
    workspace's proxy to the account SCIM API."""
    if not re.fullmatch(r"[0-9]{1,30}", group_id or ""):
        raise ValueError(f"the approvers group ID {group_id!r} isn't a SCIM ID")
    group = client.api_client.do("GET", f"/api/2.0/account/scim/v2/Groups/{group_id}") or {}
    return list(group.get("members") or [])


def check(client, warehouse: str, catalog: str, pinned: str, group_id: str, expected: dict,
          now: datetime | None = None) -> tuple[dict | None, list[str]]:
    """Everything apply mode checks of an approval, read as cap-ci: the table, its history, then the rows. A refused read raises;
    the caller turns it into a refusal by its class."""
    table_id, properties, history = read_table(client, warehouse, catalog)
    found = table_problems(table_id, properties, pinned) + history_problems(history, pinned)
    if found:
        return None, found
    by_version = {int(e["version"]): e for e in history}
    rows = read_rows(client, warehouse, catalog, expected["change_id"], expected["env"], max(by_version))
    if read_table_id(client, catalog) != pinned:  # a table renamed into place between the reads (the verifier): its rows aren't these
        return None, [f"{TABLE} changed while it was read: check it, then run again"]
    users = {}
    for row in rows:
        user_id = str(by_version.get(commit_of(row), {}).get("userId") or "")
        if user_id and user_id not in users:
            users[user_id] = read_user(client, user_id)
    members = read_members(client, group_id) if rows else []
    return approval(rows, expected, history, users, members, now or datetime.now(timezone.utc))
