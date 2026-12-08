"""H13 (E1.20) evals tests: draft_change.py refuses missing model destinations (jihughf example),
warehouses, UC securables, and workspace principals before writing any change set."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from cap_harbor import draft_change
from test_draft_change import _make_full_release_zip, _make_installed_inputs


def test_h13_draft_change_refuses_missing_destination_model_and_accepts_existing(tmp_path: Path):
    """Reproduces the live jihughf failure (`system.ai.databricks-claude-fable-5`): draft_change refuses
    before creating any change set when UC models API returns 404, and succeeds when UC returns 200."""
    rel_vol = tmp_path / "releases"
    inp_vol = tmp_path / "inputs"
    chg_vol = tmp_path / "changes"
    rel_vol.mkdir()
    inp_vol.mkdir()
    chg_vol.mkdir()

    anchor = _make_full_release_zip(rel_vol)
    _, inst_digest = _make_installed_inputs(inp_vol, env="prod")

    # 1. Missing model destination (`jihughf` example) -> refused BEFORE change folder is created!
    def api_missing(path: str, query=None):
        if path == "/api/2.1/unity-catalog/models/system.ai.databricks-claude-fable-5":
            raise RuntimeError("404 RESOURCE_DOES_NOT_EXIST: model not found")
        return {"Resources": [{"id": "1"}]}

    with pytest.raises(ValueError, match="external-name audit failed.*databricks-claude-fable-5"):
        draft_change.draft_change(
            action="add_model_service",
            env="prod",
            change_id="chg-jihughf-bad",
            base_release=anchor,
            installed_digest=inst_digest,
            note="- test jihughf missing model",
            edits_json=json.dumps({
                "service_name": "coding_fable",
                "primary_model": "system.ai.databricks-claude-fable-5",
                "add_to_extra_model_services": True,
                "add_to_claude_models": False,
                "add_to_codex_models": False,
            }),
            releases_volume=rel_vol,
            inputs_volume=inp_vol,
            changes_volume=chg_vol,
            external_name_api_get=api_missing,
        )
    assert not (chg_vol / "chg-jihughf-bad").exists()

    # 2. Existing model destination + existing pilot principal -> drafts cleanly!
    seen_paths: list[str] = []

    def api_ok(path: str, query=None):
        seen_paths.append(path)
        if path.startswith("/api/2.0/preview/scim/v2/"):
            return {"Resources": [{"id": "u-1"}]}
        return {"full_name": "system.ai.databricks-claude-opus-5-5"}

    res = draft_change.draft_change(
        action="add_model_service",
        env="prod",
        change_id="chg-opus-ok",
        base_release=anchor,
        installed_digest=inst_digest,
        note="- test valid opus model",
        edits_json=json.dumps({
            "service_name": "coding_opus_h13",
            "primary_model": "system.ai.databricks-claude-opus-5-5",
            "add_to_extra_model_services": True,
            "add_to_claude_models": False,
            "add_to_codex_models": False,
            "pilot_principals": ["pilot@example.invalid"],
        }),
        releases_volume=rel_vol,
        inputs_volume=inp_vol,
        changes_volume=chg_vol,
        external_name_api_get=api_ok,
    )
    assert res["id"] == "chg-opus-ok"
    assert "/api/2.1/unity-catalog/models/system.ai.databricks-claude-opus-5-5" in seen_paths
    assert "/api/2.0/preview/scim/v2/Users" in seen_paths
    assert all(p.startswith("/api/2.") for p in seen_paths)


def test_h13_draft_change_edit_inputs_refuses_missing_principal_and_warns_on_scim_403(tmp_path: Path):
    rel_vol = tmp_path / "releases"
    inp_vol = tmp_path / "inputs"
    chg_vol = tmp_path / "changes"
    rel_vol.mkdir()
    inp_vol.mkdir()
    chg_vol.mkdir()

    anchor = _make_full_release_zip(rel_vol)
    _, inst_digest = _make_installed_inputs(inp_vol, env="prod")
    edits = json.dumps([
        {"file": "kit.yaml", "op": "set", "path": ["command_center_group"], "value": "ghost-group-h13"}
    ])

    # 1. SCIM returns 0 resources -> refused.
    with pytest.raises(ValueError, match="external-name audit failed.*ghost-group-h13"):
        draft_change.draft_change(
            action="edit_inputs",
            env="prod",
            change_id="chg-ghost-rev",
            base_release=anchor,
            installed_digest=inst_digest,
            note="- test missing group",
            edits_json=edits,
            releases_volume=rel_vol,
            inputs_volume=inp_vol,
            changes_volume=chg_vol,
            external_name_api_get=lambda path, query=None: {"Resources": []},
        )
    assert not (chg_vol / "chg-ghost-rev").exists()

    # 2. SCIM returns 403 -> allowed with warning (never false-blocks non-SCIM readers).
    def api_403(path: str, query=None):
        raise PermissionError("403 PERMISSION_DENIED")

    res = draft_change.draft_change(
        action="edit_inputs",
        env="prod",
        change_id="chg-scim-403",
        base_release=anchor,
        installed_digest=inst_digest,
        note="- test 403 warning",
        edits_json=edits,
        releases_volume=rel_vol,
        inputs_volume=inp_vol,
        changes_volume=chg_vol,
        external_name_api_get=api_403,
    )
    assert res["id"] == "chg-scim-403"
    assert any("ghost-group-h13" in w and "permission_denied" in w for w in (res.get("warnings") or []))


def test_h13_path_safety_n4_and_missing_ops_advisory_fallback(monkeypatch, tmp_path: Path):
    """Covers path-traversal refusal (zero API requests), `_safe_api_get` `/api/2.` prefix check (kills N4),
    and explicit advisory warning when a target release's changes.py predates H13 (eval wheel does not ship ops/)."""
    import sys
    from types import SimpleNamespace

    repo = Path(__file__).resolve().parents[3]
    ops_dir = str(repo / "ops")
    if ops_dir not in sys.path:
        sys.path.insert(0, ops_dir)
    from cap_kit_ops import changes

    # 1. Path safety: crafted '/', '..', '?', '%2F' names are refused with ZERO API requests.
    old = {
        "config/prod/kit.yaml": ("100644", b'catalog: "kit_cat"\nwarehouse_id: "wh-ok"\n'),
        "config/prod/coding-agent-config.json": ("100644", b'{"enabled_agents": []}'),
    }
    new = {
        "config/prod/kit.yaml": (
            "100644",
            (
                'catalog: "kit_cat"\n'
                'warehouse_id: "wh/../../2.0/clusters/list"\n'
                "terraform:\n"
                '  trace_table: "a.b.c?x=1"\n'
                '  skills_schema: "a.b%2Fc"\n'
            ).encode("utf-8"),
        ),
        "config/prod/coding-agent-config.json": (
            "100644",
            json.dumps({
                "enabled_agents": [{
                    "agent": "claude_code",
                    "config": {"models": {"model_services": [
                        "system.ai.x/../../2.0/clusters/list",
                        "system.ai.a..b",
                        "system.ai.a?b=1",
                        "system.ai.a%2Fb",
                    ]}},
                }],
            }).encode("utf-8"),
        ),
    }
    calls: list[str] = []
    res_bad = changes.audit_external_names(old, new, "prod", api_get=lambda p, q=None: calls.append(p))
    assert calls == []
    assert len(res_bad["errors"]) == 7

    # 2. Kill mutant N4: `_safe_api_get` enforces `/api/2.` prefix and rejects traversal/query/fragment.
    for bad in ("https://evil.example/api/2.0/x", "/api/1.0/x", "/api/2.1/a/../b", "/api/2.0/x?y=1"):
        with pytest.raises(ValueError, match="refused"):
            changes._safe_api_get(lambda p, q=None: calls.append(p), bad)
    assert calls == []

    # 3. Advisory fallback when target release's changes.py lacks `audit_external_names` (wheel has no `ops/`).
    rel_vol = tmp_path / "releases"
    inp_vol = tmp_path / "inputs"
    chg_vol = tmp_path / "changes"
    rel_vol.mkdir()
    inp_vol.mkdir()
    chg_vol.mkdir()
    anchor = _make_full_release_zip(rel_vol)
    _, inst_digest = _make_installed_inputs(inp_vol, env="prod")

    orig_load = draft_change._load_verified_changes_module

    def _load_pre_h13_changes(rel: Path):
        real_mod = orig_load(rel)
        return SimpleNamespace(**{k: getattr(real_mod, k) for k in dir(real_mod) if k != "audit_external_names"})

    monkeypatch.setattr(draft_change, "_load_verified_changes_module", _load_pre_h13_changes)
    res_adv = draft_change.draft_change(
        action="edit_inputs",
        env="prod",
        change_id="chg-old-rel-advisory",
        base_release=anchor,
        installed_digest=inst_digest,
        note="- test advisory skip on pre-H13 release",
        edits_json=json.dumps([
            {"file": "kit.yaml", "op": "set", "path": ["command_center_group"], "value": "any-group"}
        ]),
        releases_volume=rel_vol,
        inputs_volume=inp_vol,
        changes_volume=chg_vol,
        external_name_api_get=lambda p, q=None: pytest.fail(f"unexpected API call: {p}"),
    )
    assert res_adv["id"] == "chg-old-rel-advisory"
    assert any("external-name audit skipped (advisory)" in w for w in (res_adv.get("warnings") or []))
