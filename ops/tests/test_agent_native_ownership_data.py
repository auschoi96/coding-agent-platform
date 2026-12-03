"""Tests pinning ops/cap_kit_ops/data/agent_native_ownership.json schema, counts, and kit policy sync."""

from __future__ import annotations

import json
import re
import tomllib
from collections import Counter
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DATA_PATH = REPO / "ops" / "cap_kit_ops" / "data" / "agent_native_ownership.json"

ALLOWED_CLASSES = frozenset({"reserved", "conditionally_reserved", "default", "shared_list", "shared_table"})
ALLOWED_FEATURES = frozenset({"models", "tracing", "smart_routing"})


def _load() -> dict:
    return json.loads(DATA_PATH.read_text(encoding="utf-8"))


def _flatten_leaf_paths(obj: dict, prefix: str = "") -> set[str]:
    out: set[str] = set()
    for k, v in obj.items():
        p = f"{prefix}.{k}" if prefix else k
        if isinstance(v, dict) and v:
            out |= _flatten_leaf_paths(v, p)
        else:
            out.add(p)
    return out


def test_metadata_and_limits() -> None:
    data = _load()
    assert data["schema_version"] == 1
    assert data["upstream_repo"] == "databricks/unity-gateway"
    assert data["upstream_commit"] == "1d6e0abe3494aa05fae02c587fd49265e382755a"
    assert data["max_bytes"] == 16384
    assert data["codex_max_depth"] == 3
    assert re.compile(data["codex_bare_key_regex"]).fullmatch("fast_mode")
    assert not re.compile(data["codex_bare_key_regex"]).fullmatch("bad.key")
    assert data["legacy_key"] == "agent_native_settings"
    assert "agent_native_config.claude_code.managed_settings" in data["legacy_migration_message"]
    assert data["agents"] == {
        "CODING_AGENT_CLAUDE_CODE": {"variant": "claude_code", "sections": ["managed_settings"]},
        "CODING_AGENT_CODEX": {"variant": "codex", "sections": ["config", "requirements"]},
    }


def test_ug_ownership_counts_and_entry_shapes() -> None:
    data = _load()
    ug = data["ug_ownership"]

    claude_ms = ug["claude_code"]["managed_settings"]
    codex_req = ug["codex"]["requirements"]
    codex_cfg = ug["codex"]["config"]

    assert len(claude_ms) == 43
    assert Counter(e["class"] for e in claude_ms) == {
        "reserved": 26,
        "conditionally_reserved": 12,
        "shared_list": 3,
        "default": 2,
    }
    assert len(codex_req) == 9
    assert Counter(e["class"] for e in codex_req) == {
        "reserved": 5,
        "conditionally_reserved": 3,
        "shared_table": 1,
    }
    assert len(codex_cfg) == 5
    assert Counter(e["class"] for e in codex_cfg) == {
        "reserved": 4,
        "shared_table": 1,
    }

    for section_name, entries in (
        ("claude_code.managed_settings", claude_ms),
        ("codex.requirements", codex_req),
        ("codex.config", codex_cfg),
    ):
        seen: set[str] = set()
        for entry in entries:
            path = entry["path"]
            assert isinstance(path, str) and path, f"{section_name}: empty path"
            assert path not in seen, f"{section_name}: duplicate path {path!r}"
            seen.add(path)
            cls = entry["class"]
            assert cls in ALLOWED_CLASSES, f"{section_name}.{path}: bad class {cls!r}"
            feat = entry["feature"]
            if cls == "conditionally_reserved":
                assert feat in ALLOWED_FEATURES, f"{section_name}.{path}: bad feature {feat!r}"
            else:
                assert feat is None, f"{section_name}.{path}: unexpected feature {feat!r}"
            assert isinstance(entry["in_managed_file"], bool)
            assert isinstance(entry["note"], str) and entry["note"].strip()


def test_kit_policy_claude_disjoint_and_covers_policy_files() -> None:
    data = _load()
    kp = data["kit_policy"]["claude_code"]["managed_settings"]

    refused_scalars = {e["path"] for e in kp["refused_scalars"]}
    strict_scalars = {e["path"] for e in kp["strict_tier_scalars"]}
    refused_tables = {e["path"] for e in kp["refused_tables"]}
    refused_arrays = {e["path"] for e in kp["refused_arrays"]}
    allowed_arrays = {e["path"] for e in kp["allowed_add_only_arrays"]}

    assert refused_arrays.isdisjoint(allowed_arrays)
    assert refused_scalars.isdisjoint(strict_scalars)
    assert "permissions.deny" in allowed_arrays
    assert "permissions.allow" in refused_arrays
    assert "allowedMcpServers" in refused_arrays
    assert "strictKnownMarketplaces" in refused_arrays

    def covered(path: str, bucket: set[str]) -> bool:
        return path in bucket or any(path == t or path.startswith(f"{t}.") for t in refused_tables)

    std = json.loads((REPO / "policies/claude/standard/managed-settings.d/60-cap-standard.json").read_text())
    for p in _flatten_leaf_paths(std):
        assert covered(p, refused_scalars | refused_arrays | allowed_arrays), (
            f"60-cap-standard.json key {p!r} is missing from agent_native_ownership.json kit_policy"
        )

    strict = json.loads((REPO / "policies/claude/strict/managed-settings.d/70-cap-strict.json").read_text())
    for p in _flatten_leaf_paths(strict):
        assert covered(p, strict_scalars | refused_arrays | allowed_arrays), (
            f"70-cap-strict.json key {p!r} is missing from agent_native_ownership.json kit_policy"
        )

    tracing = json.loads((REPO / "policies/claude/tracing/managed-settings.d/65-cap-mlflow-tracing.json").read_text())
    for p in _flatten_leaf_paths(tracing):
        assert covered(p, refused_scalars | refused_arrays | allowed_arrays), (
            f"65-cap-mlflow-tracing.json key {p!r} is missing from agent_native_ownership.json kit_policy"
        )


def test_kit_policy_codex_covers_requirements_and_managed_config() -> None:
    data = _load()
    codex_req_policy = data["kit_policy"]["codex"]["requirements"]
    codex_cfg_policy = data["kit_policy"]["codex"]["config"]

    refused_top = {e["path"] for e in codex_req_policy["refused_top_level_keys"]}
    refused_tbl = {e["path"] for e in codex_req_policy["refused_tables"]}
    assert refused_top.isdisjoint(refused_tbl)
    assert codex_req_policy["require_bare_keys"] is True
    assert set(codex_req_policy["forbidden_value_substrings"]) >= {'"""', "'''", "danger-full-access"}

    std_req = tomllib.loads((REPO / "policies/codex/standard/requirements.toml").read_text())
    for k, v in std_req.items():
        if isinstance(v, dict):
            assert k in refused_tbl, f"Codex standard requirements.toml table [{k}] missing from kit_policy.codex.requirements.refused_tables"
        else:
            assert k in refused_top, f"Codex standard requirements.toml key {k!r} missing from kit_policy.codex.requirements.refused_top_level_keys"

    cfg_refused_tbl = {e["path"] for e in codex_cfg_policy["refused_tables"]}
    assert {"analytics", "mcp_servers"} <= cfg_refused_tbl
