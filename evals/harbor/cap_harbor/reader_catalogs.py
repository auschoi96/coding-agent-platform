"""Read-only, model-free catalog isolation check in the existing known-answer Job.

The operator supplies a short-lived permit only after checking all three empty
tables. The operator rechecks the same IDs before teardown, including the key
that neither reader should see. No Job parameter can name a catalog or user.
"""

from __future__ import annotations

import json
import re
from functools import partial

from databricks.sdk.service import catalog

from cap_harbor import ontology_access, reader_checks, reader_smoke, sandbox_check
from cap_harbor.reader_policy import ID, is_uuid
from cap_harbor.reader_smoke import _Issue
from harbor_job import _short_timeout_api_client

_SIDES = ("a", "b", "key")


def _targets(permit):
    workspace, fixture, ids = (permit[k] for k in ("workspace_id", "fixture", "table_ids"))
    if (not ID.fullmatch(workspace) or not re.fullmatch("[0-9a-f]{32}", fixture) or fixture == "0" * 32
            or type(ids) is not list or len(ids) != 3 or len(set(ids)) != 3
            or not all(is_uuid(item) and item != "00000000-0000-0000-0000-000000000000" for item in ids)):
        raise _Issue("invalid_fixture")
    return {side: (f"cap_readcheck_{workspace}_{fixture}_{side}", item, side)
            for side, item in zip(_SIDES, ids, strict=True)}


def _identify(client, target):
    parent, identity, side = target
    name = parent + ".probe.marker"
    info = client.tables.get(full_name=name)
    if (info.full_name != name or info.table_id != identity or info.deleted_at is not None
            or not re.fullmatch("cap-readcheck-[0-9a-f]{32}-" + side, info.comment or "")
            or info.table_type != catalog.TableType.MANAGED or info.data_source_format != catalog.DataSourceFormat.DELTA):
        raise _Issue("identity_changed")


def _probe(client, role, side, parent, own, warehouse, workspace, active, report):
    """Keep SQL, catalog discovery and exact table discovery separate in the receipt."""
    name = parent + ".probe.marker"
    prefix = role + "_" + side + "_"
    denied = False
    with report.step(prefix + "sql", "readable" if own else "sql_denied", independent=True, before=active):
        reader_smoke._access(client, warehouse, name, own)
        denied = not own
    api = _short_timeout_api_client(client, timeout_seconds=55)
    for key, resource in (("catalog", parent), ("table", name)):
        with report.step(prefix + key, "visible" if own else "hidden", independent=True, before=active):
            # A false existence reply is meaningful only after SQL denial
            # and with the independently witnessed table still present.
            visible = reader_checks._visible(api, resource, workspace_id=workspace, denied_and_present=denied)
            if visible != own:
                raise _Issue("unexpected_visibility" if visible else "unexpected_denial")


def _run(a, report):
    w, kit, _ = reader_smoke._workspace(a, report, ontology_access.CATALOG_CHECK)
    with report.step("permit"):
        permit, attempt = sandbox_check._read_permit(w, a)
        targets = _targets(permit)
        if any(parent == kit for parent, _, _ in targets.values()):
            raise _Issue("invalid_fixture")
        active = partial(sandbox_check._recheck, w, a, permit["expires_at"], attempt)
        active()
    with report.step("trial_identity"):
        trial = reader_smoke._trial(w, a, active)
        active()
    warehouse = reader_smoke._warehouse(w, report)
    readers = (("eval", w, "a"), ("trial", trial, "b"))
    for role, client, own in readers:
        with report.step(role + "_table_identity"):
            active()
            _identify(client, targets[own])
    for role, client, own in readers:
        for side, (parent, _, _) in targets.items():
            _probe(client, role, side, parent, own == side, warehouse, permit["workspace_id"], active, report)
    with report.step("recheck"):
        for _, client, own in readers:
            active()
            _identify(client, targets[own])
        active()


def check(a) -> None:
    report = reader_smoke._Report()
    with sandbox_check._quiet():
        try:
            _run(a, report)
        except Exception:
            report.failed = report.failed or "unavailable"
    result = {"status": "failed" if report.failed else "passed", "steps": report.steps}
    print("CAP_READER_CATALOGS_V1 " + json.dumps(result, sort_keys=True), flush=True)
    if report.failed:
        raise RuntimeError(f"SANDBOX_CHECK_UNAVAILABLE: {report.failed}") from None
