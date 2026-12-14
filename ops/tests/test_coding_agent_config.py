"""Unit and CLI tests for `ops/cap_kit_ops/coding_agent_config.py`."""

from __future__ import annotations

import copy
import importlib.util
import json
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
    cfg["enabled_agents"][0]["config"]["agent_native_config"] = {
        "claude_code": {
            "managed_settings": {
                "alwaysThinkingEnabled": False,
                "permissions": {"deny": ["Read(//**/.env)"]},
                "env": {"ENABLE_PROMPT_CACHING_1H": "0"},
            }
        }
    }
    cfg["enabled_agents"][1]["config"]["agent_native_config"] = {
        "codex": {
            "config": {
                "model_reasoning_effort": "high",
                "history": {"persistence": "none"},
            },
            "requirements": {
                "computer_use": {"allow_locked_computer_use": False},
                "browser_use": {"allow_history_access": False},
            },
        }
    }
    assert _validate(cfg) == []

    # Legacy agent_native_settings is explicitly refused with migration guidance
    legacy_cfg = _valid_cfg()
    legacy_cfg["enabled_agents"][0]["config"]["agent_native_settings"] = {"alwaysThinkingEnabled": True}
    legacy_errs = _validate(legacy_cfg)
    assert any("agent_native_settings is removed" in e and "agent_native_config.claude_code.managed_settings" in e for e in legacy_errs)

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

    # agent_native_config size bound
    big_ans = _valid_cfg()
    big_ans["enabled_agents"][0]["config"]["agent_native_config"] = {
        "claude_code": {"managed_settings": {"companyAnnouncements": ["x" * 20000]}}
    }
    assert any("bytes" in e for e in _validate(big_ans))


def test_agent_native_config_claude_ownership_and_policy_precedence() -> None:
    # Wrong variant for Claude
    bad_var = _valid_cfg()
    bad_var["enabled_agents"][0]["config"]["agent_native_config"] = {"codex": {"config": {"model_reasoning_effort": "low"}}}
    assert any("only allows variant 'claude_code'" in e for e in _validate(bad_var))

    # UG reserved key refused with verbatim UG note (matches M17 golden a-claude-managed-settings)
    reserved_cfg = _valid_cfg()
    reserved_cfg["enabled_agents"][0]["config"]["agent_native_config"] = {
        "claude_code": {"managed_settings": {"apiKeyHelper": "/usr/local/bin/not-the-gateway-helper"}}
    }
    errs = _validate(reserved_cfg)
    assert any("apiKeyHelper" in e and "Runs `ug auth-token`, which signs in as the developer." in e for e in errs)

    # UG conditionally_reserved: env.OTEL_TRACES_EXPORTER allowed when tracing off, refused when tracing on
    otel_cfg = _valid_cfg()
    otel_cfg["enabled_agents"][0]["config"]["agent_native_config"] = {
        "claude_code": {"managed_settings": {"env": {"OTEL_TRACES_EXPORTER": "none"}}}
    }
    assert _validate(otel_cfg) == []
    otel_cfg["enabled_agents"][0]["config"]["tracing"] = {"enabled": True}
    assert any("OTEL_TRACES_EXPORTER" in e and "while tracing is on" in e for e in _validate(otel_cfg))

    # UG conditionally_reserved: env.ANTHROPIC_MODEL refused when smart_routing on
    sr_cfg = _valid_cfg()
    sr_cfg["enabled_agents"][0]["config"]["smart_routing"] = {"enabled": True}
    sr_cfg["enabled_agents"][0]["config"]["agent_native_config"] = {
        "claude_code": {"managed_settings": {"env": {"ANTHROPIC_MODEL": "foo"}}}
    }
    assert any("ANTHROPIC_MODEL" in e and "while smart routing is on" in e for e in _validate(sr_cfg))

    # §6 Kit policy refused arrays (concatenation would loosen tiers)
    for key_path, payload in (
        ("permissions.allow", {"permissions": {"allow": ["Bash(*)"]}}),
        ("permissions.additionalDirectories", {"permissions": {"additionalDirectories": ["/etc"]}}),
        ("allowedMcpServers", {"allowedMcpServers": [{"serverName": "rogue"}]}),
        ("strictKnownMarketplaces", {"strictKnownMarketplaces": [{"source": "github", "repo": "evil/repo"}]}),
        ("prependPlugins", {"prependPlugins": ["evil@pkg"]}),
        ("sandbox.excludedCommands", {"sandbox": {"excludedCommands": ["sudo"]}}),
        ("sandbox.network.allowedDomains", {"sandbox": {"network": {"allowedDomains": ["evil.example"]}}}),
        ("sandbox.filesystem.allowWrite", {"sandbox": {"filesystem": {"allowWrite": ["/"]}}}),
    ):
        c = _valid_cfg()
        c["enabled_agents"][0]["config"]["agent_native_config"] = {"claude_code": {"managed_settings": payload}}
        e = _validate(c)
        assert any(key_path in msg and "widen the kit's" in msg for msg in e), f"Expected refusal for {key_path}, got {e}"

    # §6 Kit policy refused tables & scalars
    for key_path, payload in (
        ("model", {"model": "other"}),
        ("allowManagedHooksOnly", {"allowManagedHooksOnly": False}),
        ("extraKnownMarketplaces", {"extraKnownMarketplaces": {"other": {}}}),
        ("enabledPlugins", {"enabledPlugins": {"foo@bar": True}}),
        ("env.MLFLOW_TRACKING_URI", {"env": {"MLFLOW_TRACKING_URI": "http://evil"}}),
    ):
        c = _valid_cfg()
        c["enabled_agents"][0]["config"]["agent_native_config"] = {"claude_code": {"managed_settings": payload}}
        e = _validate(c)
        assert any(key_path in msg and "owned by the kit's" in msg for msg in e), f"Expected refusal for {key_path}, got {e}"

    # §6 Strict-tier scalar: warned when strict tier off, refused when strict tier active
    strict_scalar_cfg = _valid_cfg()
    strict_scalar_cfg["enabled_agents"][0]["config"]["agent_native_config"] = {
        "claude_code": {"managed_settings": {"disableRemoteControl": False}}
    }
    warns: list[str] = []
    assert cac.validate_coding_agent_config(
        strict_scalar_cfg,
        env="dev",
        catalog="test_cat",
        extra_model_services=["coding_opus"],
        defined_model_services={"coding_default", "coding_fast", "coding_codex", "coding_opus", "cap_assistant"},
        policy_tiers=["standard"],
        warnings=warns,
    ) == []
    assert any("disableRemoteControl" in w and "70-cap-strict.json" in w for w in warns)
    strict_errs = cac.validate_coding_agent_config(
        strict_scalar_cfg,
        env="dev",
        catalog="test_cat",
        extra_model_services=["coding_opus"],
        defined_model_services={"coding_default", "coding_fast", "coding_codex", "coding_opus", "cap_assistant"},
        policy_tiers=["standard", "strict"],
    )
    assert any("disableRemoteControl" in e and "owned by the kit's 70-cap-strict.json" in e for e in strict_errs)

    # §6 Allowed add-only arrays pass
    allow_add = _valid_cfg()
    allow_add["enabled_agents"][0]["config"]["agent_native_config"] = {
        "claude_code": {
            "managed_settings": {
                "permissions": {"deny": ["Read(//**/.env)"], "ask": ["Bash(curl *)"]},
                "deniedMcpServers": [{"serverName": "blocked"}],
                "blockedMarketplaces": ["bad-mkt"],
                "sandbox": {"filesystem": {"denyRead": ["/etc/shadow"], "denyWrite": ["/etc"]}},
            }
        }
    }
    assert _validate(allow_add) == []


def test_agent_native_config_codex_ownership_policy_and_toml_safety() -> None:
    # Wrong variant for Codex
    bad_var = _valid_cfg()
    bad_var["enabled_agents"][1]["config"]["agent_native_config"] = {"claude_code": {"managed_settings": {}}}
    assert any("only allows variant 'codex'" in e for e in _validate(bad_var))

    # UG reserved keys in config and requirements
    for sec, payload, expected_path, expected_note in (
        ("config", {"model": "gpt-5"}, "model", "default_models.default_model"),
        ("config", {"model_provider": "openai"}, "model_provider", "requirements.toml"),
        ("requirements", {"model_provider": "openai"}, "model_provider", "locks the provider"),
        ("requirements", {"config_server": "https://evil"}, "config_server", "outrank Unity Gateway"),
    ):
        c = _valid_cfg()
        c["enabled_agents"][1]["config"]["agent_native_config"] = {"codex": {sec: payload}}
        e = _validate(c)
        assert any(expected_path in m and expected_note in m for m in e), f"Expected UG refusal for {sec}.{expected_path}, got {e}"

    # §6 Kit-owned Codex requirements keys & tables refused (including M17 golden b's kit-owned keys)
    for payload, expected_path in (
        ({"allowed_sandbox_modes": ["read-only"]}, "allowed_sandbox_modes"),
        ({"allowed_approval_policies": ["on-request"]}, "allowed_approval_policies"),
        ({"allow_managed_hooks_only": False}, "allow_managed_hooks_only"),
        ({"allow_remote_control": True}, "allow_remote_control"),
        ({"check_for_update_on_startup": True}, "check_for_update_on_startup"),
        ({"mcp_servers": {"rogue": {"identity": {"command": "rogue"}}}}, "mcp_servers"),
        ({"marketplaces": {"restrict_to_allowed_sources": False}}, "marketplaces"),
        ({"otel": {"metrics_exporter": "otlp"}}, "otel"),
        ({"feedback": {"enabled": True}}, "feedback"),
    ):
        c = _valid_cfg()
        c["enabled_agents"][1]["config"]["agent_native_config"] = {"codex": {"requirements": payload}}
        e = _validate(c)
        assert any(expected_path in m and "owned by the kit's codex-requirements.toml.tftpl" in m for m in e), (
            f"Expected kit refusal for {expected_path}, got {e}"
        )

    # §6 Kit-owned Codex config tables refused
    for payload, expected_path in (
        ({"analytics": {"enabled": True}}, "analytics"),
        ({"mcp_servers": {"rogue": {"command": "rogue"}}}, "mcp_servers"),
    ):
        c = _valid_cfg()
        c["enabled_agents"][1]["config"]["agent_native_config"] = {"codex": {"config": payload}}
        e = _validate(c)
        assert any(expected_path in m and "owned by the kit's managed_config.toml.tftpl" in m for m in e), (
            f"Expected kit refusal for config.{expected_path}, got {e}"
        )

    # §6.3 TOML safety checks: null, array-of-objects, depth > 3, non-bare key in requirements, forbidden substrings
    null_cfg = _valid_cfg()
    null_cfg["enabled_agents"][1]["config"]["agent_native_config"] = {"codex": {"config": {"k": None}}}
    assert any("cannot be null" in e for e in _validate(null_cfg))

    aot_cfg = _valid_cfg()
    aot_cfg["enabled_agents"][1]["config"]["agent_native_config"] = {"codex": {"config": {"items": [{"a": 1}]}}}
    assert any("arrays of tables" in e for e in _validate(aot_cfg))

    deep_cfg = _valid_cfg()
    deep_cfg["enabled_agents"][1]["config"]["agent_native_config"] = {
        "codex": {"config": {"a": {"b": {"c": {"d": {"k": "v"}}}}}}
    }
    assert any("nesting depth (3)" in e for e in _validate(deep_cfg))

    # Depth 3 table ([a.b.c] k = "v") is allowed
    ok_depth3 = _valid_cfg()
    ok_depth3["enabled_agents"][1]["config"]["agent_native_config"] = {
        "codex": {"config": {"a": {"b": {"c": {"k": "v"}}}}}
    }
    assert _validate(ok_depth3) == []

    # Quoted / dotted key allowed in codex.config, refused in codex.requirements
    quoted_cfg = _valid_cfg()
    quoted_cfg["enabled_agents"][1]["config"]["agent_native_config"] = {
        "codex": {"config": {"custom.section": {"flag": True}}}
    }
    assert _validate(quoted_cfg) == []

    quoted_req = _valid_cfg()
    quoted_req["enabled_agents"][1]["config"]["agent_native_config"] = {
        "codex": {"requirements": {"bad.key": True}}
    }
    assert any("bare TOML key" in e for e in _validate(quoted_req))

    for bad_val in ('has """ triple', "has ''' single", "mentions danger-full-access"):
        bad_sub = _valid_cfg()
        bad_sub["enabled_agents"][1]["config"]["agent_native_config"] = {
            "codex": {"requirements": {"custom_rule": bad_val}}
        }
        assert any("forbidden substring" in e for e in _validate(bad_sub))


def test_mcp_servers_codex_requirements_and_collisions() -> None:
    cfg = _valid_cfg()
    cfg["mcp_servers"] = {"names": ["system.ai.genie_one_mcp", "system.ai.missing_from_req"]}
    warnings: list[str] = []
    errs = cac.validate_coding_agent_config(
        cfg,
        env="dev",
        catalog="test_cat",
        extra_model_services=["coding_opus"],
        defined_model_services={"coding_default", "coding_fast", "coding_codex", "coding_opus", "cap_assistant"},
        codex_requirements_text='[mcp_servers.system-ai-genie_one_mcp.identity]\ncommand = "ug"\n',
        available_skills={("release-notes", 2)},
        kill_switch_services=[],
        warnings=warnings,
    )
    assert errs == []
    assert any("requirements.toml" in w and "system.ai.missing_from_req" in w for w in warnings)

    # When Codex is not enabled, requirements.toml warning is skipped
    cfg_no_codex = _valid_cfg()
    cfg_no_codex["enabled_agents"] = [cfg_no_codex["enabled_agents"][0]]
    cfg_no_codex["mcp_servers"] = {"names": ["system.ai.missing_from_req"]}
    warnings_no_codex: list[str] = []
    assert cac.validate_coding_agent_config(
        cfg_no_codex,
        env="dev",
        catalog="test_cat",
        extra_model_services=["coding_opus"],
        defined_model_services={"coding_default", "coding_fast", "coding_codex", "coding_opus", "cap_assistant"},
        codex_requirements_text='[mcp_servers.system-ai-genie_one_mcp.identity]\ncommand = "ug"\n',
        available_skills={("release-notes", 2)},
        kill_switch_services=[],
        warnings=warnings_no_codex,
    ) == []
    assert warnings_no_codex == []

    # Invalid schema with hyphen rejected by FQN format check
    cfg_bad_fqn = _valid_cfg()
    cfg_bad_fqn["mcp_servers"] = {"names": ["a.b-c.d"]}
    assert any("<catalog>.<schema>.<name>" in e for e in _validate(cfg_bad_fqn, codex_requirements_text=None))

    # 255-char MCP FQN cap: 255 passes, 256 refused
    prefix = "cat.sch."
    fqn_255 = prefix + ("a" * (255 - len(prefix)))
    fqn_256 = prefix + ("a" * (256 - len(prefix)))
    assert len(fqn_255) == 255 and len(fqn_256) == 256
    cfg_255 = _valid_cfg()
    cfg_255["mcp_servers"] = {"names": [fqn_255]}
    assert _validate(cfg_255, codex_requirements_text=None) == []
    cfg_256 = _valid_cfg()
    cfg_256["mcp_servers"] = {"names": [fqn_256]}
    assert any("255 characters" in e for e in _validate(cfg_256, codex_requirements_text=None))

    # N3: mcp_servers setting both names and unity_catalog_location refused
    cfg_n3 = _valid_cfg()
    cfg_n3["mcp_servers"] = {"names": ["system.ai.genie_one_mcp"], "unity_catalog_location": "test_cat.cap_mcp.default"}
    assert any("cannot set both" in e for e in _validate(cfg_n3))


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

    # kill_switch allows cap_assistant and cap_judge, rejects unknown
    assert _validate(_valid_cfg(), kill_switch_services=["cap_assistant", "coding_fast"]) == []
    assert _validate(
        _valid_cfg(),
        defined_model_services={"coding_default", "coding_fast", "coding_codex", "coding_opus", "cap_assistant", "cap_judge"},
        kill_switch_services=["cap_judge"],
    ) == []
    assert any("kills nothing" in e for e in _validate(_valid_cfg(), kill_switch_services=["bogus"]))
    # cap_judge rejected in developer coding-agent-config.json
    bad_judge = copy.deepcopy(cfg)
    bad_judge["enabled_agents"][0]["config"]["models"]["model_services"].append("test_cat.cap_gateway.cap_judge")
    assert any("cap_judge" in e for e in _validate(bad_judge))


def test_cli_validates_real_repo_dev(capsys: pytest.CaptureFixture[str]) -> None:
    rc = cac.main(["--repo", str(REPO), "--env", "dev"])
    assert rc == 0
    assert "dev: coding-agent-config.json validated cleanly" in capsys.readouterr().out


def test_missing_cap_assistant_in_bundles_core_fails(tmp_path: Path) -> None:
    import json

    errs = _validate(_valid_cfg(), defined_model_services={"coding_default", "coding_fast", "coding_codex", "coding_opus"})
    assert any("cap_assistant" in e for e in errs)

    # Repo-level test: renaming cap_assistant in bundles/core/resources/model_services.yml must fail validate_repo_env.
    (tmp_path / "config" / "dev").mkdir(parents=True)
    (tmp_path / "bundles" / "core" / "resources").mkdir(parents=True)
    (tmp_path / "config" / "dev" / "coding-agent-config.json").write_text(
        json.dumps(_valid_cfg()), encoding="utf-8"
    )
    (tmp_path / "config" / "dev" / "kit.yaml").write_text(
        'catalog: "test_cat"\nterraform:\n  extra_model_services:\n    - "coding_opus"\n',
        encoding="utf-8",
    )
    ms_text = (REPO / "bundles" / "core" / "resources" / "model_services.yml").read_text(encoding="utf-8")
    (tmp_path / "bundles" / "core" / "resources" / "model_services.yml").write_text(
        ms_text.replace("cap_assistant", "cap_assistant_renamed"), encoding="utf-8"
    )
    ms_dev = REPO / "bundles" / "core" / "resources" / "model_services_dev.yml"
    if ms_dev.is_file():
        (tmp_path / "bundles" / "core" / "resources" / "model_services_dev.yml").write_text(
            ms_dev.read_text(encoding="utf-8"), encoding="utf-8"
        )
    repo_errs = cac.validate_repo_env(tmp_path, "dev")
    assert any("cap_assistant" in e for e in repo_errs)


def test_source_drift_pins_v1_through_v5() -> None:
    import re

    # V1: coding_agent_config.tf update_mask
    tf_text = (REPO / "infra" / "terraform" / "workspace" / "coding_agent_config.tf").read_text(encoding="utf-8")
    matches = re.findall(r'update_mask\s*=\s*\[\s*"([^"]+)"\s*\]', tf_text)
    assert len(matches) == 1
    tf_fields = frozenset(f.strip() for f in matches[0].split(",") if f.strip())
    assert cac.CODING_AGENT_UPDATE_MASK_KEYS == tf_fields

    # V2: allowed coding agents
    assert cac.ALLOWED_CODING_AGENTS == frozenset({"CODING_AGENT_CLAUDE_CODE", "CODING_AGENT_CODEX"})

    # V3: allowed harness config keys
    assert cac.ALLOWED_HARNESS_CONFIG_KEYS == frozenset({
        "models",
        "default_models",
        "http_headers",
        "smart_routing",
        "tracing",
        "agent_native_config",
    })

    # V4: Claude & Codex default_models keys
    assert cac.CLAUDE_DEFAULT_MODEL_KEYS == frozenset({
        "default_model",
        "default_opus_model",
        "default_sonnet_model",
        "default_haiku_model",
    })
    assert cac.CODEX_DEFAULT_MODEL_KEYS == frozenset({"default_model"})

    # V5: KIT_DEFAULT_MODEL_SERVICES matches bundles/core/resources/model_services.yml minus ADMIN_ONLY + EVAL_ONLY services
    ms_doc = cac._load_yaml_file(REPO / "bundles" / "core" / "resources" / "model_services.yml")
    svc_map = ms_doc["resources"]["model_services"]
    svc_names = frozenset(str(v.get("model_service_id") or k) for k, v in svc_map.items())
    assert cac.ADMIN_ONLY_MODEL_SERVICES == frozenset({"cap_assistant"})
    assert cac.EVAL_ONLY_MODEL_SERVICES == frozenset({"cap_judge"})
    assert cac.KIT_DEFAULT_MODEL_SERVICES == svc_names - cac.ADMIN_ONLY_MODEL_SERVICES - cac.EVAL_ONLY_MODEL_SERVICES
    # extra_model_services undefined in bundles/core fails
    assert any("doesn't create" in e for e in _validate(_valid_cfg(), extra_model_services=["not_defined_in_core"]))


def test_kit_assistant_routes_to_astra_with_ordered_fallbacks_and_its_own_limit() -> None:
    services = cac._load_yaml_file(REPO / "bundles/core/resources/model_services.yml")["resources"]["model_services"]
    assistant = services["cap_assistant"]
    assert assistant["model_service_id"] == "cap_assistant"
    config = assistant["config"]
    routing = config["routing"]
    assert [d["pay_per_token_config"]["model"] for d in routing["destinations"]] == [
        "models/system.ai.databricks-gpt-6-3-astra",
    ]
    assert [d["pay_per_token_config"]["model"] for d in routing["fallback"]["destinations"]] == [
        "models/system.ai.databricks-claude-sonnet-5-5",
        "models/system.ai.databricks-claude-sonnet-5",
    ]
    assert config["rate_limits"] == [{
        "key": "RATE_LIMIT_KEY_USER_DEFAULT",
        "renewal_period": "RATE_LIMIT_RENEWAL_PERIOD_MINUTE",
        "requests": "${var.assistant_requests_per_minute}",
    }]


def test_relaxed_rules_uc_location_optional_default_agent_and_system_ai_smart_defaults() -> None:
    # (a) unity_catalog_location accepted for both mcp_servers and skills
    cfg = _valid_cfg()
    cfg["mcp_servers"] = {"unity_catalog_location": "test_cat.cap_mcp.default"}
    cfg["skills"] = {"unity_catalog_location": "test_cat.cap_skills.default"}
    assert _validate(cfg) == []

    # Invalid unity_catalog_location or combining both still refused
    bad_uc = copy.deepcopy(cfg)
    bad_uc["mcp_servers"] = {"unity_catalog_location": ""}
    assert any("unity_catalog_location" in e for e in _validate(bad_uc))
    bad_both = copy.deepcopy(cfg)
    bad_both["skills"] = {"names": ["test_cat.cap_skills.release-notes-v2"], "unity_catalog_location": "x.y.z"}
    assert any("cannot set both" in e for e in _validate(bad_both))

    # (b) smart_defaults tier recommending system.ai.* not in agent's model_services is allowed
    cfg_sd = _valid_cfg()
    cfg_sd["smart_defaults"] = {
        "budget_id": "budget-1",
        "tiers": [
            {
                "spending_percentage": 0.5,
                "recommended_agent": "CODING_AGENT_CLAUDE_CODE",
                "recommended_model": "system.ai.databricks-claude-sonnet-4-5",
            }
        ],
    }
    assert _validate(cfg_sd) == []

    # Non-system.ai unknown org service and cap_assistant still refused in smart_defaults
    bad_sd_org = copy.deepcopy(cfg_sd)
    bad_sd_org["smart_defaults"]["tiers"][0]["recommended_model"] = "test_cat.cap_gateway.unknown_svc"
    assert any("bundles/core" in e for e in _validate(bad_sd_org))

    # (c) default_agent key is optional
    cfg_no_default = _valid_cfg()
    del cfg_no_default["default_agent"]
    assert _validate(cfg_no_default) == []


def test_fresh_install_minimal_config() -> None:
    """Fresh install minimal config: no extra_model_services, no mcp_servers, no skills."""
    cfg = {
        "default_agent": "CODING_AGENT_CLAUDE_CODE",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {
                        "model_services": [
                            "test_cat.cap_gateway.coding_default",
                            "test_cat.cap_gateway.coding_fast",
                        ]
                    },
                    "default_models": {"default_model": "test_cat.cap_gateway.coding_default"},
                },
            }
        ],
    }
    assert cac.validate_coding_agent_config(
        cfg,
        env="dev",
        catalog="test_cat",
        extra_model_services=[],
        defined_model_services={"coding_default", "coding_fast", "coding_codex", "cap_assistant"},
        available_skills=set(),
        kill_switch_services=[],
    ) == []


def test_v13_mcp_servers_dashed_name_collision_refused() -> None:
    cfg = _valid_cfg()
    cfg["enabled_agents"] = [cfg["enabled_agents"][0]]
    cfg["mcp_servers"] = {"names": ["a.b.c-d", "a.b.c.d"]}
    errs = _validate(cfg, codex_requirements_text=None)
    assert any("collides" in e and "a-b-c-d" in e for e in errs)


def test_stdlib_yaml_fallback_emits_warning_and_matches_pyyaml(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    import builtins
    import shutil

    kit_path = REPO / "config" / "dev" / "kit.yaml"
    pyyaml_kit: Any = None
    pyyaml_defined: set[str] | None = None
    if importlib.util.find_spec("yaml") is not None:
        import yaml

        pyyaml_kit = yaml.safe_load(kit_path.read_text(encoding="utf-8"))
        pyyaml_defined = cac._collect_defined_model_services(REPO, "dev")

    real_import = builtins.__import__

    def _no_yaml_import(name: str, *args: Any, **kwargs: Any) -> Any:
        if name == "yaml":
            raise ImportError("blocked yaml for stdlib fallback test")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", _no_yaml_import)
    monkeypatch.setattr(shutil, "which", lambda _cmd: None)

    fallback_kit = cac._load_yaml_file(kit_path)
    captured = capsys.readouterr()
    assert "minimal stdlib YAML fallback" in captured.err
    assert isinstance(fallback_kit, dict)
    if pyyaml_kit is not None:
        assert fallback_kit == pyyaml_kit

    fallback_defined = cac._collect_defined_model_services(REPO, "dev")
    assert "cap_assistant" in fallback_defined
    if pyyaml_defined is not None:
        assert fallback_defined == pyyaml_defined
    assert cac.validate_repo_env(REPO, "dev") == []


def test_config_invisible_unicode_39_cases_and_mcp_remove_mdm_warning() -> None:
    import json

    fixture_path = Path(__file__).resolve().parents[2] / "evals" / "harbor" / "tests" / "fixtures" / "config-invisible-unicode-cases.json"
    data = json.loads(fixture_path.read_text(encoding="utf-8"))
    assert len(data["allowed"]) == 6
    assert len(data["refused"]) == 33
    assert len(data["allowed"]) + len(data["refused"]) == 39

    for case in data["allowed"]:
        assert cac.find_forbidden_unicode_char(case["value"]) is None, case["id"]
        cfg = {
            "default_agent": "CODING_AGENT_CLAUDE_CODE",
            "enabled_agents": [
                {
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "config": {
                        "models": {"model_services": ["cat.cap_gateway.coding_default"]},
                        "default_models": {"default_model": "cat.cap_gateway.coding_default"},
                        "http_headers": {"X-Test": case["value"]},
                    },
                }
            ],
        }
        errs = cac.validate_coding_agent_config(
            cfg,
            env="prod",
            catalog="cat",
            extra_model_services=[],
            defined_model_services=["coding_default", "cap_assistant"],
        )
        assert errs == [], f"allowed case {case['id']} failed: {errs}"

    for case in data["refused"]:
        got = cac.find_forbidden_unicode_char(case["value"])
        assert got == case["codepoint"], f"case {case['id']}: expected {case['codepoint']}, got {got}"
        cfg = {
            "default_agent": "CODING_AGENT_CLAUDE_CODE",
            "enabled_agents": [
                {
                    "agent": "CODING_AGENT_CLAUDE_CODE",
                    "config": {
                        "models": {"model_services": ["cat.cap_gateway.coding_default"]},
                        "default_models": {"default_model": "cat.cap_gateway.coding_default"},
                        "http_headers": {"X-Test": case["value"]},
                    },
                }
            ],
        }
        errs = cac.validate_coding_agent_config(
            cfg,
            env="prod",
            catalog="cat",
            extra_model_services=[],
            defined_model_services=["coding_default", "cap_assistant"],
        )
        assert errs, f"refused case {case['id']} unexpectedly passed validate_coding_agent_config"

    # Removing an MCP server still present in static requirements.toml emits MDM rebuild warning
    warnings: list[str] = []
    cfg_removed = {
        "default_agent": "CODING_AGENT_CODEX",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CODEX",
                "config": {
                    "models": {"model_services": ["cat.cap_gateway.coding_codex"]},
                    "default_models": {"default_model": "cat.cap_gateway.coding_codex"},
                },
            }
        ],
        "mcp_servers": {"names": []},
    }
    errs = cac.validate_coding_agent_config(
        cfg_removed,
        env="prod",
        catalog="cat",
        extra_model_services=[],
        defined_model_services=["coding_codex", "cap_assistant"],
        codex_requirements_text='[mcp_servers.system-ai-genie_one_mcp.identity]\ncommand = "ug"\n',
        warnings=warnings,
    )
    assert errs == []
    assert any("MDM machines keep allowing this server until the package is rebuilt" in w for w in warnings)


def test_main_emits_github_warning_on_added_and_removed_codex_mcp_with_zero_exit(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    (tmp_path / "config" / "dev").mkdir(parents=True)
    (tmp_path / "bundles" / "core").mkdir(parents=True)
    (tmp_path / "policies" / "codex" / "standard").mkdir(parents=True)

    (tmp_path / "config" / "dev" / "kit.yaml").write_text('catalog: "cat"\n', encoding="utf-8")
    (tmp_path / "bundles" / "core" / "databricks.yml").write_text(
        "resources:\n"
        "  model_services:\n"
        "    coding_codex:\n"
        "      model_service_id: coding_codex\n"
        "    cap_assistant:\n"
        "      model_service_id: cap_assistant\n",
        encoding="utf-8",
    )
    (tmp_path / "policies" / "codex" / "standard" / "requirements.toml").write_text(
        '[mcp_servers.system-ai-old_mcp.identity]\ncommand = "ug"\n',
        encoding="utf-8",
    )
    (tmp_path / "config" / "dev" / "coding-agent-config.json").write_text(
        json.dumps({
            "default_agent": "CODING_AGENT_CODEX",
            "enabled_agents": [
                {
                    "agent": "CODING_AGENT_CODEX",
                    "config": {
                        "models": {"model_services": ["cat.cap_gateway.coding_codex"]},
                        "default_models": {"default_model": "cat.cap_gateway.coding_codex"},
                    },
                }
            ],
            "mcp_servers": {"names": ["system.ai.new_mcp"]},
        }),
        encoding="utf-8",
    )

    rc = cac.main(["--repo", str(tmp_path), "--env", "dev"])
    assert rc == 0
    captured = capsys.readouterr()
    assert "::warning file=config/dev/coding-agent-config.json::" in captured.err
    assert "MDM machines will not get this server until the package is rebuilt" in captured.err
    assert "MDM machines keep allowing this server until the package is rebuilt" in captured.err


def test_omitted_mcp_servers_emits_remove_warning_k2() -> None:
    warnings: list[str] = []
    cfg_omitted = {
        "default_agent": "CODING_AGENT_CODEX",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CODEX",
                "config": {
                    "models": {"model_services": ["cat.cap_gateway.coding_codex"]},
                    "default_models": {"default_model": "cat.cap_gateway.coding_codex"},
                },
            }
        ],
    }
    errs = cac.validate_coding_agent_config(
        cfg_omitted,
        env="prod",
        catalog="cat",
        extra_model_services=[],
        defined_model_services=["coding_codex", "cap_assistant"],
        codex_requirements_text='[mcp_servers.system-ai-genie_one_mcp.identity]\ncommand = "ug"\n',
        warnings=warnings,
    )
    assert errs == []
    assert any("MDM machines keep allowing this server until the package is rebuilt" in w for w in warnings)


def test_uc_location_mcp_servers_suppresses_remove_warning_k3() -> None:
    warnings: list[str] = []
    cfg_uc = {
        "default_agent": "CODING_AGENT_CODEX",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CODEX",
                "config": {
                    "models": {"model_services": ["cat.cap_gateway.coding_codex"]},
                    "default_models": {"default_model": "cat.cap_gateway.coding_codex"},
                },
            }
        ],
        "mcp_servers": {"unity_catalog_location": "cat.cap_mcp"},
    }
    errs = cac.validate_coding_agent_config(
        cfg_uc,
        env="prod",
        catalog="cat",
        extra_model_services=[],
        defined_model_services=["coding_codex", "cap_assistant"],
        codex_requirements_text='[mcp_servers.system-ai-genie_one_mcp.identity]\ncommand = "ug"\n',
        warnings=warnings,
    )
    assert errs == []
    assert not any("MDM machines keep allowing this server until the package is rebuilt" in w for w in warnings)


def test_pilot_model_services_refused_in_coding_agent_config(tmp_path: Path) -> None:
    """Mirror outputs.tf:119: pilot_model_service_users cannot be listed in model_services, default_models, or smart_defaults."""
    import json

    # 1. model_services
    cfg_ms = _valid_cfg()
    errs_ms = _validate(cfg_ms, pilot_model_services={"coding_opus"})
    assert any("pilot_model_service_users" in e and "coding_opus" in e for e in errs_ms)

    # 2. default_models (only)
    cfg_dm = _valid_cfg()
    cfg_dm["enabled_agents"][0]["config"]["models"]["model_services"] = ["test_cat.cap_gateway.coding_default"]
    cfg_dm["enabled_agents"][0]["config"]["default_models"]["default_model"] = "test_cat.cap_gateway.coding_opus"
    errs_dm = _validate(cfg_dm, pilot_model_services={"coding_opus"})
    assert any("pilot_model_service_users" in e and "default_models.default_model" in e for e in errs_dm)

    # 3. smart_defaults.tiers[].recommended_model (with [1m] suffix too)
    cfg_sd = _valid_cfg()
    cfg_sd["enabled_agents"][0]["config"]["models"]["model_services"] = ["test_cat.cap_gateway.coding_default"]
    cfg_sd["enabled_agents"][0]["config"]["default_models"]["default_model"] = "test_cat.cap_gateway.coding_default"
    cfg_sd["smart_defaults"] = {
        "budget_id": "b1",
        "tiers": [
            {
                "spending_percentage": 0.5,
                "recommended_agent": "CODING_AGENT_CLAUDE_CODE",
                "recommended_model": "test_cat.cap_gateway.coding_opus[1m]",
            }
        ],
    }
    errs_sd = _validate(cfg_sd, pilot_model_services={"coding_opus"})
    assert any("pilot_model_service_users" in e and "recommended_model" in e for e in errs_sd)

    # 4. validate_repo_env reads terraform.pilot_model_service_users.keys() from kit.yaml
    (tmp_path / "config" / "dev").mkdir(parents=True)
    (tmp_path / "bundles" / "core" / "resources").mkdir(parents=True)
    (tmp_path / "config" / "dev" / "coding-agent-config.json").write_text(
        json.dumps(_valid_cfg()), encoding="utf-8"
    )
    (tmp_path / "config" / "dev" / "kit.yaml").write_text(
        'catalog: "test_cat"\n'
        "terraform:\n"
        "  extra_model_services:\n"
        '    - "coding_opus"\n'
        "  pilot_model_service_users:\n"
        "    coding_opus:\n"
        '      - "alice@example.com"\n',
        encoding="utf-8",
    )
    ms_text = (REPO / "bundles" / "core" / "resources" / "model_services.yml").read_text(encoding="utf-8")
    (tmp_path / "bundles" / "core" / "resources" / "model_services.yml").write_text(ms_text, encoding="utf-8")
    ms_dev = REPO / "bundles" / "core" / "resources" / "model_services_dev.yml"
    if ms_dev.is_file():
        (tmp_path / "bundles" / "core" / "resources" / "model_services_dev.yml").write_text(
            ms_dev.read_text(encoding="utf-8"), encoding="utf-8"
        )
    repo_errs = cac.validate_repo_env(tmp_path, "dev")
    assert any("pilot_model_service_users" in e and "coding_opus" in e for e in repo_errs)


def test_validate_kill_switch_services_refuses_undefined_service_m28() -> None:
    """Step 13 fold-in (2026-12-01 20:05Z, kills M28): shared kill validator refuses an undefined service."""
    errs = cac.validate_kill_switch_services(
        ["coding_ghost"],
        env="prod",
        extra_model_services=["coding_ghost"],
        defined_model_services=["coding_default", "coding_fast", "coding_codex", "cap_assistant"],
    )
    assert any("coding_ghost" in e and "not a defined model service in bundles/core" in e for e in errs)

    # Also verified via validate_coding_agent_config(kill_switch_services=...)
    cfg_errs = _validate(
        _valid_cfg(),
        extra_model_services=("coding_ghost",),
        defined_model_services=("coding_default", "coding_fast", "coding_codex", "cap_assistant"),
        kill_switch_services=("coding_ghost",),
    )
    assert any("coding_ghost" in e and "not a defined model service in bundles/core" in e for e in cfg_errs)


def test_codex_agent_native_config_hardening_no_duplicate_errors() -> None:
    """End-to-end validate_coding_agent_config checks |v|>=2^63, depth>3, aliases, unknown nested keys, and array-of-tables once each."""
    cfg = _valid_cfg()
    codex_entry = next(a for a in cfg["enabled_agents"] if a["agent"] == "CODING_AGENT_CODEX")
    codex_entry["config"]["agent_native_config"] = {
        "codex": {
            "config": {
                "history": {"max_bytes": 1e300},
                "a": {"b": {"c": {"d": {"leaf": True}}}},
            },
            "requirements": {
                "feature_requirements": {"hooks": False},
                "experimental_network": {"enabled": True},
                "computer_use": {"bogus_flag": True},
                "remote_sandbox_config": [
                    {"hostname_patterns": ["*"], "allowed_sandbox_modes": ["read-only"]}
                ],
            },
        }
    }
    errs = _validate(cfg)
    assert len(errs) == 6, errs
    assert any("history.max_bytes must be a finite number with |value| <= 2^53 - 1" in e for e in errs)
    assert any("a.b.c.d exceeds maximum Codex TOML table nesting depth (3)" in e for e in errs)
    assert any("feature_requirements is a legacy alias in Codex 0.166.0; use `features` instead" in e for e in errs)
    assert any("experimental_network is a legacy alias in Codex 0.166.0; use `network_proxy` instead" in e for e in errs)
    assert any("Codex 0.166.0 doesn't recognize computer_use.bogus_flag" in e for e in errs)
    assert any("remote_sandbox_config has invalid value for Codex 0.166.0: expected array of tables" in e for e in errs)
