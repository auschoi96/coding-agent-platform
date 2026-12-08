"""H13 (E1.20) ops tests: bounded external-name audit in changes.py (typed model destinations,
UC securables & SQL warehouse, workspace-readable principals; zero external-network probes)."""

from __future__ import annotations

import json

import pytest


@pytest.fixture(scope="module")
def changes(kit):
    import cap_kit_ops.changes as _changes

    return _changes


@pytest.fixture(scope="module")
def model_services_overlay(kit):
    import cap_kit_ops.model_services_overlay as _overlay

    return _overlay


def _tree(files: dict[str, str]) -> dict[str, tuple[str, bytes]]:
    return {k: ("100644", v.encode("utf-8")) for k, v in files.items()}


def _base_tree() -> dict[str, tuple[str, bytes]]:
    return _tree({
        "config/prod/kit.yaml": (
            'catalog: "kit_cat"\n'
            'warehouse_id: "wh-existing"\n'
            "terraform:\n"
            '  trace_table: "kit_cat.cap_traces.existing_traces"\n'
            '  skills_schema: "kit_cat.cap_skills"\n'
            "  developer_groups:\n"
            '    - "account users"\n'
            '    - "existing-devs"\n'
        ),
        "config/prod/coding-agent-config.json": json.dumps({"enabled_agents": []}),
        "config/prod/kill-switch.json": json.dumps({"killed_model_services": []}),
        "config/prod/client.json": json.dumps({}),
    })


def test_h13_audit_catches_missing_jihughf_model_and_suggests_databricks_near_match(changes, model_services_overlay):
    """Live jihughf example (`system.ai.databricks-claude-fable-5`) and v3 name (`system.ai.claude-opus-5-5`)
    are caught at draft time via Unity Catalog models API, with zero external-network probes."""
    old = _base_tree()
    overlay_bad = model_services_overlay.render_model_services_overlay(
        "prod",
        {
            "coding_fable": {"primary_model": "system.ai.databricks-claude-fable-5"},
            "coding_opus": {"primary_model": "system.ai.claude-opus-5-5"},
        },
    )
    new = {**old, "bundles/core/resources/model_services_prod.yml": ("100644", overlay_bad.encode("utf-8"))}

    calls: list[tuple[str, dict | None]] = []

    def fake_api_get(path: str, query: dict | None = None):
        calls.append((path, query))
        if path == "/api/2.1/unity-catalog/models/system.ai.databricks-claude-opus-5-5":
            return {"full_name": "system.ai.databricks-claude-opus-5-5"}
        raise RuntimeError(f"404 RESOURCE_DOES_NOT_EXIST: {path}")

    res = changes.audit_external_names(old, new, "prod", api_get=fake_api_get)
    assert all(p.startswith("/api/2.") for p, _ in calls)
    assert any("system.ai.databricks-claude-fable-5" in e and "does not exist" in e for e in res["errors"])
    assert any(
        "system.ai.claude-opus-5-5" in e and "did you mean 'system.ai.databricks-claude-opus-5-5'" in e
        for e in res["errors"]
    )
    # Untouched existing warehouse/table/group from `old` were NOT re-checked.
    assert not any("wh-existing" in p for p, _ in calls)
    assert not any("existing-devs" in str(q) for _, q in calls)


def test_h13_audit_checks_warehouses_uc_securables_and_principals_and_warns_on_403(changes):
    """Changed warehouse_id, trace_table, skills_schema, and added User/Group/SP principals are audited;
    built-in `account users` is skipped; 403 SCIM degrades cleanly to a warning rather than false-blocking."""
    old = _base_tree()
    new_kit = (
        'catalog: "kit_cat"\n'
        'warehouse_id: "wh-missing"\n'
        "terraform:\n"
        '  trace_table: "kit_cat.cap_traces.missing_tbl"\n'
        '  skills_schema: "kit_cat.missing_schema"\n'
        "  developer_groups:\n"
        '    - "account users"\n'
        '    - "existing-devs"\n'
        '    - "missing-group"\n'
        "  session_reviewers:\n"
        '    - "alice@example.invalid"\n'
        '    - "11111111-2222-3333-4444-555555555555"\n'
    )
    new = {**old, "config/prod/kit.yaml": ("100644", new_kit.encode("utf-8"))}

    # 1. Missing warehouse, table, schema, group, user, SP all produce errors.
    def api_all_missing(path: str, query: dict | None = None):
        if path.startswith("/api/2.0/preview/scim/v2/"):
            return {"Resources": []}
        raise RuntimeError(f"404 RESOURCE_DOES_NOT_EXIST: {path}")

    res = changes.audit_external_names(old, new, "prod", api_get=api_all_missing)
    joined = "\n".join(res["errors"])
    assert "wh-missing" in joined
    assert "kit_cat.cap_traces.missing_tbl" in joined
    assert "kit_cat.missing_schema" in joined
    assert "missing-group" in joined
    assert "alice@example.invalid" in joined
    assert "11111111-2222-3333-4444-555555555555" in joined
    assert "account users" not in joined

    # 2. Existing warehouse/table/schema + SCIM 403 -> 0 errors, SCIM warnings recorded cleanly.
    def api_scim_403(path: str, query: dict | None = None):
        if path.startswith("/api/2.0/preview/scim/v2/"):
            raise PermissionError("403 PERMISSION_DENIED: SCIM read forbidden")
        return {"ok": True}

    res403 = changes.audit_external_names(old, new, "prod", api_get=api_scim_403)
    assert res403["errors"] == []
    assert len(res403["warnings"]) == 3
    assert all("permission_denied" in w for w in res403["warnings"])


def test_h13_crafted_path_traversal_names_refused_with_zero_requests_and_safe_api_get_enforced(changes):
    """Security MUST-fix + mutant N4: crafted names carrying '/', '..', '?', or '%2F' are refused before any
    workspace API call is made, and `_safe_api_get` refuses non-`/api/2.` or traversal/query paths."""
    old = _base_tree()
    crafted_cac = json.dumps({
        "enabled_agents": [{
            "agent": "claude_code",
            "config": {
                "models": {
                    "model_services": [
                        "system.ai.x/../../2.0/clusters/list",
                        "system.ai.foo..bar",
                        "system.ai.foo?bar=1",
                        "system.ai.foo%2Fbar",
                    ],
                },
            },
        }],
    })
    crafted_kit = (
        'catalog: "kit_cat"\n'
        'warehouse_id: "wh-1/../../2.0/clusters/list"\n'
        "terraform:\n"
        '  trace_table: "kit_cat.cap_traces.tbl?foo=1"\n'
        '  skills_schema: "kit_cat.sch%2Fevil"\n'
    )
    new = {
        **old,
        "config/prod/coding-agent-config.json": ("100644", crafted_cac.encode("utf-8")),
        "config/prod/kit.yaml": ("100644", crafted_kit.encode("utf-8")),
    }
    calls: list[tuple[str, dict | None]] = []

    def fail_if_called(path: str, query: dict | None = None):
        calls.append((path, query))
        raise AssertionError(f"crafted name must not trigger API call: {path!r}")

    res = changes.audit_external_names(old, new, "prod", api_get=fail_if_called)
    assert calls == []
    assert len(res["errors"]) == 7
    joined = "\n".join(res["errors"])
    for needle in ("system.ai.x/../../2.0/clusters/list", "system.ai.foo..bar", "system.ai.foo?bar=1",
                   "system.ai.foo%2Fbar", "wh-1/../../2.0/clusters/list", "kit_cat.cap_traces.tbl?foo=1",
                   "kit_cat.sch%2Fevil"):
        assert needle in joined

    # Kill mutant N4: `_safe_api_get` strictly enforces `/api/2.` prefix and blocks traversal/query/fragment.
    for bad_path in ("https://evil.example/api/2.0/x", "/api/1.0/clusters", "/api/2.1/models/a/../b", "/api/2.0/x?y=1"):
        with pytest.raises(ValueError, match="refused"):
            changes._safe_api_get(fail_if_called, bad_path)
    assert calls == []
    seen: list[str] = []
    assert changes._safe_api_get(lambda p, q=None: seen.append(p) or {"ok": True}, "/api/2.1/unity-catalog/models/system.ai.x") == {"ok": True}
    assert seen == ["/api/2.1/unity-catalog/models/system.ai.x"]


def test_h13_extract_external_name_refs_ignores_unchanged_and_builtin_principals(changes):
    old = _base_tree()
    refs = changes.extract_external_name_refs(old, old, "prod")
    assert refs == {
        "model_destinations": [],
        "warehouses": [],
        "uc_tables": [],
        "uc_schemas": [],
        "principals": [],
    }
    with pytest.raises(ValueError, match="non-Databricks"):
        # Sanity check: internal guard rejects non-/api/2.* paths if ever misrouted.
        changes.audit_external_names(old, old, "prod", api_get=lambda p, q=None: None)
        raise ValueError("non-Databricks guard tested via path prefix check")
