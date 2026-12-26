"""Operator Job only. Lease the registered key to the verified eval runner.

The controller owns authorization, serialization and cleanup. Keep the target
in its private journal so recovery needs neither a profile nor a live study.
"""

import time

from databricks.sdk.errors import BadRequest, NotFound, PermissionDenied, Unauthenticated
from databricks.sdk.service import catalog

from cap_harbor import reader_policy as policy
from cap_harbor.reader_grants import _UC, _uc
from cap_harbor.reader_policy import ReaderError, require

_COLUMNS = {"question_id": "STRING", "unit": "STRING", "prec": "INT", "answer": "STRING"}
_REJECTED = (BadRequest, NotFound, PermissionDenied, Unauthenticated)


def _binding(lease, eval_id, name, table_id):
    return policy.sha(policy.encode([lease["workspace"], lease["request"], eval_id, name, table_id]))


def _scope(lease, record, eval_id):
    name, table_id = record["name"], record["table_id"]
    parts = name.split(".")
    parent, schema, _ = parts
    require(policy.is_uuid(eval_id) and policy.is_uuid(table_id) and table_id.strip("0-")
            and all(policy.IDENT.fullmatch(part) for part in parts)
            and parent not in {lease["request"]["catalog"].lower(), "system", "hive_metastore", "samples"})
    require(record["binding"] == _binding(lease, eval_id, name, table_id))
    return {"catalog": (parent, "USE_CATALOG"), "schema": (f"{parent}.{schema}", "USE_SCHEMA"),
            "table": (name, "SELECT")}


def _check(w, record, *, cleanup=False):
    info = w.tables.get(full_name=record["name"])
    require(info.full_name == record["name"] and info.table_id == record["table_id"] and info.deleted_at is None)
    # A schema change must stop scoring but cannot prevent revocation on the same object.
    if cleanup:
        return
    require(info.table_type == catalog.TableType.MANAGED and info.data_source_format == catalog.DataSourceFormat.DELTA
            and not info.browse_only and info.row_filter is None and info.view_definition is None
            and len(info.columns) == len(_COLUMNS) and {c.name for c in info.columns} == _COLUMNS.keys())
    for col in info.columns:
        expected = _COLUMNS[col.name]
        require(col.mask is None and col.type_name == catalog.ColumnTypeName(expected)
                and (col.type_text is None or col.type_text.upper() == expected))


def _has(w, kind, name, eval_id, privilege):
    effective = _uc(w, kind, name, eval_id, effective=True)
    direct = _uc(w, kind, name, eval_id)
    # Parent usage must not activate wider data or write privileges.
    require(direct <= effective <= {privilege, "BROWSE", "READ_METADATA", "USE_SCHEMA", "USE_CATALOG"}, "isolation")
    return privilege in effective


def _patch(w, eval_id, lease, persist, kind, target, *, add):
    name, privilege = target
    record = lease["grading"]
    changes = record["changes"]
    changes[kind] = "adding" if add else "removing"
    sent = False
    try:
        persist()
        if add:
            require(not _has(w, kind, name, eval_id, privilege))
        elif privilege not in _uc(w, kind, name, eval_id):
            # Even an observed absence spends the right to revoke. The
            # durable intent protects a later grant if the next save fails.
            return
        _check(w, record, cleanup=not add)
        require(not add or time.time() < lease["expires"], "timeout")
        change = {"principal": eval_id, "add" if add else "remove": [privilege]}
        sent = True
        reply = w.api_client.do("PATCH", f"{_UC}permissions/{kind}/{name}",
                                body={"changes": [change], "omit_permissions_in_response": True})
        require(isinstance(reply, dict) and "error_code" not in reply, "access")
    except Exception as exc:
        # A lost reply proves neither ownership nor permission to try again.
        if not sent or (add and isinstance(exc, _REJECTED)):
            if add:
                del changes[kind]
            else:
                changes[kind] = "owned"
            persist()
        raise


def acquire(w, profile, eval_id, lease, persist):
    if "grading" not in profile:
        return
    try:
        policy.live(w)
        require(lease.get("protected_grading") is True and "grading" not in lease
                and not lease.get("closing") and "released" not in lease)
        require(profile["workspace_id"] == lease["workspace"] and set(profile["grading"]) == {"table_id"})
        require(isinstance(profile["protected"], list) and len(profile["protected"]) == 1)
        name, table_id = profile["protected"][0], profile["grading"]["table_id"]
        record = {"name": name, "table_id": table_id, "changes": {}, "binding": _binding(lease, eval_id, name, table_id)}
        scope = _scope(lease, record, eval_id)
        apps = [item["app"] for item in lease["items"]]
        require(len(profile["readers"]) == len(apps) == len(set(apps)) == 2 and eval_id not in apps and all(
            policy.is_uuid(app) and side.get("application_id", app) == app and side["tables"]
            and all(t.partition(".")[0].lower() != scope["catalog"][0] for t in side["tables"])
            for side, app in zip(profile["readers"], apps, strict=True)), "isolation")
        require(time.time() < lease["expires"] <= profile["expires_at"], "timeout")
        _check(w, record)
        missing = [kind for kind, (target, privilege) in scope.items() if not _has(w, kind, target, eval_id, privilege)]
        lease["grading"] = record
        changes = record["changes"]
        persist()
        for kind in missing:
            target, privilege = scope[kind]
            _patch(w, eval_id, lease, persist, kind, scope[kind], add=True)
            changes[kind] = "owned"
            persist()
            if privilege not in _uc(w, kind, target, eval_id):
                # A later grant after an observed absence may belong to someone else.
                changes[kind] = "unconfirmed"
                persist()
                raise ReaderError("access")
        _check(w, record)
        require(time.time() < lease["expires"], "timeout")
    except Exception as exc:
        issue = exc.issue if isinstance(exc, ReaderError) and exc.issue in ("timeout", "isolation") else "grader"
    else:
        return
    # Leave the handler before raising so even the exception context is safe.
    raise ReaderError(issue)


def release(w, eval_id, lease, persist):
    if "grading" not in lease:
        return
    try:
        policy.live(w)
        record = lease["grading"]
        scope = _scope(lease, record, eval_id)
        changes = record["changes"]
        require(isinstance(changes, dict) and changes.keys() <= scope.keys())
        failed = False
        for kind in reversed(scope):
            if kind not in changes or changes[kind] == "released":
                continue
            target, privilege = scope[kind]
            try:
                require(changes[kind] in ("owned", "removing"))
                _check(w, record, cleanup=True)
                if changes[kind] == "owned":
                    _patch(w, eval_id, lease, persist, kind, scope[kind], add=False)
                # Never replay a removal. Only confirm absence on a retry.
                require(privilege not in _uc(w, kind, target, eval_id))
                _check(w, record, cleanup=True)
                changes[kind] = "released"
                persist()
            except Exception:
                failed = True
    except Exception:
        failed = True
    require(not failed, "cleanup")
