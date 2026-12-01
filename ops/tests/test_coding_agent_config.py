"""Unit and CLI tests for `ops/cap_kit_ops/coding_agent_config.py`."""

from __future__ import annotations

import copy
import importlib.util
from pathlib import Path
from typing import Any

import pytest

REPO = Path(__file__).resolve().parents[2]
_CAC_PATH = REPO / "ops" / "cap_kit_ops" / "coding_agent_config.py"
_SPEC = importlib.util.spec_from_file_location("test_isolated_coding_agent_config", _CAC_PATH)
assert _SPEC and _SPEC.loader
cac = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(cac)


def _valid_cfg() -> dict[str, Any]:
    return {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {
                        "model_services": [
                            "test_cat.cap_gateway.coding_default",
                            "test_cat.cap_gateway.coding_fast",
                            "test_cat.cap_gateway.coding_opus",
                        ]
                    },
                    "default_models": {
                        "default_model": "test_cat.cap_gateway.coding_default",
                        "default_opus_model": "test_cat.cap_gateway.coding_opus",
                        "default_sonnet_model": "test_cat.cap_gateway.coding_default",
                        "default_haiku_model": "test_cat.cap_gateway.coding_fast",
                    },
                },
            },
            {
                "agent": "CODING_AGENT_CODEX",
                "config": {
                    "models": {
                        "model_services": [
                            "test_cat.cap_gateway.coding_codex",
                        ]
                    },
                    "default_models": {
                        "default_model": "test_cat.cap_gateway.coding_codex",
                    },
                },
            },
        ],
        "mcp_servers": {"names": ["system.ai.genie_one_mcp"]},
    }


def _validate(cfg: Any, **overrides: Any) -> list[str]:
    kwargs: dict[str, Any] = {
        "env": "dev",
        "catalog": "test_cat",
        "extra_model_services": ["coding_opus"],
        "defined_model_services": {"coding_default", "coding_fast", "coding_codex", "coding_opus", "cap_assistant"},
        "codex_requirements_text": '[mcp_servers.system-ai-genie_one_mcp.identity]\ncommand = "ug"\n',
        "available_skills": {("release-notes", 1), ("release-notes", 2)},
        "kill_switch_services": [],
    }
    kwargs.update(overrides)
    return cac.validate_coding_agent_config(cfg, **kwargs)


def test_valid_config_passes_cleanly() -> None:
    assert _validate(_valid_cfg()) == []


def test_load_json_no_duplicates_refuses_dups_and_nonfinite() -> None:
    with pytest.raises(ValueError, match="duplicate JSON key"):
        cac.load_json_no_duplicates('{"a": 1, "a": 2}')
    with pytest.raises(ValueError, match="non-finite"):
        cac.load_json_no_duplicates('{"a": NaN}')
    with pytest.raises(ValueError, match="invalid JSON"):
        cac.load_json_no_duplicates("{not json")
    assert cac.load_json_no_duplicates('{"a": 1}') == {"a": 1}


def test_top_level_and_enabled_agents_validation() -> None:
    assert "must be a JSON object" in _validate(["bad"])[0]

    cfg = _valid_cfg()
    cfg["unknown_key"] = 1
    assert any("outside update_mask" in e for e in _validate(cfg))

    cfg = _valid_cfg()
    cfg["enabled_agents"] = []
    assert any("non-empty list" in e for e in _validate(cfg))

    cfg = _valid_cfg()
    cfg["enabled_agents"].append(copy.deepcopy(cfg["enabled_agents"][0]))
    assert any("duplicate enabled_agents" in e for e in _validate(cfg))

    cfg = _valid_cfg()
    cfg["enabled_agents"][0]["agent"] = "CODING_AGENT_GEMINI"
    assert any("ALLOWED_CODING_AGENTS" in e or "must be one of" in e for e in _validate(cfg))

    cfg = _valid_cfg()
    cfg["enabled_agents"][0]["config"]["bogus"] = True
    assert any("unsupported keys" in e for e in _validate(cfg))

    cfg = _valid_cfg()
    cfg["default_agent"] = "CODING_AGENT_CODEX"
    cfg["enabled_agents"] = [cfg["enabled_agents"][0]]
    assert any("must appear in enabled_agents" in e for e in _validate(cfg))


def test_models_cap_assistant_catalog_grants_and_system_ai() -> None:
    for bad in (
        "test_cat.cap_gateway.cap_assistant",
        "test_cat.cap_gateway.cap_assistant[1m]",
        "cap_assistant",
    ):
        cfg = _valid_cfg()
        cfg["enabled_agents"][0]["config"]["models"]["model_services"].append(bad)
        assert any("cap_assistant" in e for e in _validate(cfg)), bad

    cfg = _valid_cfg()
    cfg["enabled_agents"][0]["config"]["models"]["model_services"].append("other_cat.cap_gateway.coding_default")
    assert any("catalog" in e for e in _validate(cfg))

    cfg = _valid_cfg()
    cfg["enabled_agents"][0]["config"]["models"]["model_services"].append("test_cat.cap_gateway.not_defined")
    assert any("bundles/core" in e for e in _validate(cfg))

    cfg = _valid_cfg()
    assert any("gets no EXECUTE grants" in e for e in _validate(cfg, extra_model_services=[]))

    # Direct system.ai.* entry is allowed
    cfg = _valid_cfg()
    cfg["enabled_agents"][0]["config"]["models"]["model_services"].append("system.ai.claude-sonnet-4-5")
    assert _validate(cfg) == []

    # Control chars rejected
    cfg = _valid_cfg()
    cfg["enabled_agents"][0]["config"]["models"]["model_services"].append("system.ai.bad\nmodel")
    assert any("control characters" in e for e in _validate(cfg))


def test_default_models_keys_and_membership() -> None:
    cfg = _valid_cfg()
    cfg["enabled_agents"][1]["config"]["default_models"]["default_opus_model"] = "test_cat.cap_gateway.coding_codex"
    assert any("invalid key 'default_opus_model'" in e for e in _validate(cfg))

    cfg = _valid_cfg()
    cfg["enabled_agents"][0]["config"]["default_models"]["default_opus_model"] = "test_cat.cap_gateway.coding_codex"
    assert any("not in CODING_AGENT_CLAUDE_CODE's model_services" in e for e in _validate(cfg))


def test_per_harness_settings_validation() -> None:
    cfg = _valid_cfg()
    cfg["enabled_agents"][0]["config"]["http_headers"] = {"X-Team": "platform"}
    cfg["enabled_agents"][0]["config"]["smart_routing"] = {"enabled": True, "rules": [{"mode": "fast"}]}
    cfg["enabled_agents"][0]["config"]["tracing"] = {"enabled": True, "sample_rate": 0.5}
    cfg["enabled_agents"][0]["config"]["agent_native_settings"] = {"theme": "dark"}
    assert _validate(cfg) == []

    # Header injection rejected
    bad_hdr = copy.deepcopy(cfg)
    bad_hdr["enabled_agents"][0]["config"]["http_headers"] = {"X-Team": "val\r\nX-Evil: 1"}
    assert any("control characters" in e for e in _validate(bad_hdr))

    bad_hdr_name = copy.deepcopy(cfg)
    bad_hdr_name["enabled_agents"][0]["config"]["http_headers"] = {"X Bad:Header": "ok"}
    assert any("invalid header name" in e for e in _validate(bad_hdr_name))

    too_many_hdr = copy.deepcopy(cfg)
    too_many_hdr["enabled_agents"][0]["config"]["http_headers"] = {f"X-H-{i}": "v" for i in range(33)}
    assert any("max 32" in e for e in _validate(too_many_hdr))

    too_long_val = copy.deepcopy(cfg)
    too_long_val["enabled_agents"][0]["config"]["http_headers"] = {"X-Big": "a" * 1025}
    assert any("exceeds 1024" in e for e in _validate(too_long_val))

    # Tracing must be flat scalar values
    bad_trace = copy.deepcopy(cfg)
    bad_trace["enabled_agents"][0]["config"]["tracing"] = {"nested": {"a": 1}}
    assert any("scalar value" in e for e in _validate(bad_trace))

    # agent_native_settings size bound
    big_ans = copy.deepcopy(cfg)
    big_ans["enabled_agents"][0]["config"]["agent_native_settings"] = {"blob": "x" * 20000}
    assert any("bytes" in e for e in _validate(big_ans))


def test_mcp_servers_codex_requirements_and_collisions() -> None:
    cfg = _valid_cfg()
    cfg["mcp_servers"] = {"names": ["system.ai.genie_one_mcp", "system.ai.missing_from_req"]}
    errs = _validate(cfg)
    assert any("requirements.toml" in e and "system.ai.missing_from_req" in e for e in errs)

    # When Codex is not enabled, requirements.toml check is skipped
    cfg_no_codex = _valid_cfg()
    cfg_no_codex["enabled_agents"] = [cfg_no_codex["enabled_agents"][0]]
    cfg_no_codex["mcp_servers"] = {"names": ["system.ai.missing_from_req"]}
    assert _validate(cfg_no_codex) == []

    # Invalid schema with hyphen rejected by FQN format check
    cfg_bad_fqn = _valid_cfg()
    cfg_bad_fqn["mcp_servers"] = {"names": ["a.b-c.d"]}
    assert any("<catalog>.<schema>.<name>" in e for e in _validate(cfg_bad_fqn, codex_requirements_text=None))


def test_skills_and_smart_defaults_and_kill_switch() -> None:
    cfg = _valid_cfg()
    cfg["skills"] = {"names": ["test_cat.cap_skills.release-notes-v2"]}
    cfg["smart_defaults"] = {
        "budget_id": "budget-1",
        "tiers": [
            {
                "spending_percentage": 0.8,
                "recommended_agent": "CODING_AGENT_CLAUDE_CODE",
                "recommended_model": "test_cat.cap_gateway.coding_fast",
            }
        ],
    }
    assert _validate(cfg) == []

    # Missing skill on disk
    bad_skill = copy.deepcopy(cfg)
    bad_skill["skills"] = {"names": ["test_cat.cap_skills.release-notes-v99"]}
    assert any("skills/release-notes/v99/release-notes/SKILL.md" in e for e in _validate(bad_skill))

    # Bad skill format
    bad_skill_fmt = copy.deepcopy(cfg)
    bad_skill_fmt["skills"] = {"names": ["test_cat.cap_skills.release-notes"]}
    assert any("skills/README.md" in e for e in _validate(bad_skill_fmt))

    # smart_defaults bounds & bool rejection
    for bad_pct in (0, 0.0, -0.1, 1.5, True, float("nan")):
        bad_sd = copy.deepcopy(cfg)
        bad_sd["smart_defaults"]["tiers"][0]["spending_percentage"] = bad_pct
        assert any("spending_percentage" in e for e in _validate(bad_sd)), bad_pct

    # smart_defaults cap_assistant rejected
    bad_sd_asst = copy.deepcopy(cfg)
    bad_sd_asst["smart_defaults"]["tiers"][0]["recommended_model"] = "test_cat.cap_gateway.cap_assistant"
    assert any("cap_assistant" in e for e in _validate(bad_sd_asst))

    # kill_switch allows cap_assistant, rejects unknown
    assert _validate(_valid_cfg(), kill_switch_services=["cap_assistant", "coding_fast"]) == []
    assert any("kills nothing" in e for e in _validate(_valid_cfg(), kill_switch_services=["bogus"]))


def test_cli_validates_real_repo_dev(capsys: pytest.CaptureFixture[str]) -> None:
    rc = cac.main(["--repo", str(REPO), "--env", "dev"])
    assert rc == 0
    assert "dev: coding-agent-config.json validated cleanly" in capsys.readouterr().out
