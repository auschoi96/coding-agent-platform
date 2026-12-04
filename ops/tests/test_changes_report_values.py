"""Unit tests for Finding 0 value-naming branches in ops/cap_kit_ops/changes.py report()."""
import hashlib
import json

import pytest

try:
    import yaml
except ImportError:  # Python 3.10 ops venv intentionally excludes PyYAML
    yaml = None

from conftest import REPO

ENV = "prod"


@pytest.fixture(scope="module")
def changes(kit):
    import cap_kit_ops.changes as changes_mod

    return changes_mod


def base_tree() -> dict[str, tuple[str, bytes]]:
    return {
        f"config/{ENV}/kit.yaml": ("100644", b'catalog: "cap_cat"\n'),
        f"config/{ENV}/coding-agent-config.json": (
            "100644",
            json.dumps(
                {
                    "default_agent": "CODING_AGENT_CLAUDE_CODE",
                    "enabled_agents": [
                        {
                            "agent": "CODING_AGENT_CLAUDE_CODE",
                            "config": {
                                "models": {
                                    "model_services": [
                                        "cap_cat.cap_gateway.coding_default",
                                        "cap_cat.cap_gateway.coding_fast",
                                    ]
                                },
                                "default_models": {
                                    "default_model": "cap_cat.cap_gateway.coding_default",
                                    "default_haiku_model": "cap_cat.cap_gateway.coding_fast",
                                },
                            },
                        }
                    ],
                    "mcp_servers": {"names": ["system.ai.genie_one_mcp"]},
                    "skills": {"names": ["cap_cat.cap_skills_stable.release-notes-v1"]},
                }
            ).encode("utf-8"),
        ),
        f"config/{ENV}/kill-switch.json": ("100644", json.dumps({"killed_model_services": []}).encode("utf-8")),
        f"config/{ENV}/client.json": ("100644", b"{}\n"),
    }


def test_stdlib_plain_yaml_matches_shipped_model_services_files(changes):
    """_parse_plain_yaml reads both shipped model_services*.yml files identically to PyYAML (and works on stdlib-only Python 3.10)."""
    for rel in ("bundles/core/resources/model_services.yml", "bundles/core/resources/model_services_dev.yml"):
        raw = (REPO / rel).read_text(encoding="utf-8")
        parsed = changes._parse_plain_yaml(raw)
        assert isinstance(parsed, dict) and parsed
        if yaml is not None:
            assert parsed == yaml.safe_load(raw), rel


def test_stdlib_plain_yaml_refuses_anchors_aliases_and_tags(changes):
    for bad_yaml in ("a: &anchor 1\nb: *anchor\n", "a: !!str 123\n", "a: yes\n"):
        with pytest.raises(ValueError, match="non-plain YAML"):
            changes._parse_plain_yaml(bad_yaml)


def test_report_model_services_names_destinations_fallbacks_and_rate_limits(changes):
    old = base_tree()
    svc_yaml = (
        "targets:\n"
        "  kit:\n"
        "    resources:\n"
        "      model_services:\n"
        "        coding_sonnet_cand:\n"
        "          parent: schemas/${resources.schemas.cap_gateway.id}\n"
        "          model_service_id: coding_sonnet_cand\n"
        "          config:\n"
        "            routing:\n"
        "              destinations:\n"
        "                - name: claude-sonnet-5-5\n"
        "                  destination_type: DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL\n"
        "                  pay_per_token_config:\n"
        "                    model: models/system.ai.databricks-claude-sonnet-5-5\n"
        "              fallback:\n"
        "                destinations:\n"
        "                  - name: claude-sonnet-5\n"
        "                    destination_type: DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL\n"
        "                    pay_per_token_config:\n"
        "                      model: models/system.ai.databricks-claude-sonnet-5\n"
        "            rate_limits:\n"
        "              - key: RATE_LIMIT_KEY_USER_DEFAULT\n"
        "                renewal_period: RATE_LIMIT_RENEWAL_PERIOD_MINUTE\n"
        "                requests: 90\n"
        "        coding_opus_nofallback:\n"
        "          parent: schemas/${resources.schemas.cap_gateway.id}\n"
        "          model_service_id: coding_opus_nofallback\n"
        "          config:\n"
        "            routing:\n"
        "              destinations:\n"
        "                - name: claude-opus-5-5\n"
        "                  destination_type: DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL\n"
        "                  pay_per_token_config:\n"
        "                    model: models/system.ai.databricks-claude-opus-5-5\n"
    ).encode("utf-8")
    path = f"bundles/core/resources/model_services_{ENV}.yml"
    new = {**old, path: ("100644", svc_yaml)}

    # Must work both without load_yaml (stdlib parser) and when deploy.py's load_yaml raises on .yml
    def deploy_style_loader(_txt: str):
        raise ValueError("unreadable")

    loaders = [None, deploy_style_loader, *([yaml.safe_load] if yaml is not None else [])]
    for loader in loaders:
        lines = changes.report(old, new, ENV, load_yaml=loader)
        assert len(lines) == 1
        line = lines[0]
        assert line.startswith(f"add {path} [model services changed:")
        assert (
            "model_service coding_sonnet_cand (targets.kit): "
            "destinations=(DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL:models/system.ai.databricks-claude-sonnet-5-5); "
            "fallback=(DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL:models/system.ai.databricks-claude-sonnet-5); "
            "rate_limits=(USER_DEFAULT=90 req/MINUTE)"
        ) in line
        assert (
            "model_service coding_opus_nofallback (targets.kit): "
            "destinations=(DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL:models/system.ai.databricks-claude-opus-5-5); "
            "fallback=(none); rate_limits=(default)"
        ) in line
        assert "non-system.ai" not in line


def test_report_model_services_flags_non_system_ai_and_redacts_provider_secrets(changes):
    old = base_tree()
    ext_yaml = (
        "resources:\n"
        "  model_provider_services:\n"
        "    ext_openai:\n"
        "      config:\n"
        "        provider_type: OPENAI\n"
        "        openai_config:\n"
        "          base_url: https://api.vendor.example/v1\n"
        "        provider_secret:\n"
        "          plaintext: sk-SUPER-SECRET-DO-NOT-PRINT-9999\n"
        "  model_services:\n"
        "    coding_ext:\n"
        "      config:\n"
        "        routing:\n"
        "          destinations:\n"
        "            - name: ext-gpt\n"
        "              destination_type: DESTINATION_TYPE_EXTERNAL_FOUNDATION_MODEL\n"
        "              external_model_config:\n"
        "                model_provider_service: model-provider-services/cap_cat.cap_gateway.ext_openai\n"
        "                target: gpt-5-external\n"
    ).encode("utf-8")
    path = f"bundles/core/resources/model_services_{ENV}.yml"
    lines = changes.report(old, {**old, path: ("100644", ext_yaml)}, ENV)
    assert len(lines) == 1
    line = lines[0]
    assert "sk-SUPER-SECRET-DO-NOT-PRINT-9999" not in line
    assert "model_provider_service ext_openai (resources): provider_type=OPENAI, host=https://api.vendor.example/v1" in line
    assert "non-system.ai provider ext_openai" in line
    assert "non-system.ai destination in coding_ext" in line
    assert "DESTINATION_TYPE_EXTERNAL_FOUNDATION_MODEL" in line
    assert "gpt-5-external" in line
    assert "https://api.vendor.example/v1" in line

    # Removing a service in modify or delete explicitly names the removed service
    removed_lines = changes.report({**old, path: ("100644", ext_yaml)}, old, ENV)
    assert len(removed_lines) == 1
    assert "model_service removed: coding_ext (resources)" in removed_lines[0]
    assert "model_provider_service removed: ext_openai (resources)" in removed_lines[0]


def test_report_skills_names_every_file_size_sha256_sanitized_excerpt_and_full_text_note(changes):
    old = base_tree()
    skill_md = (
        b"---\n"
        b"name: incident-triage\n"
        b"---\n"
        b"\n"
        b"# Incident\x07 Triage [evil-bracket]\n"
        b"Line four should not appear in the 3-line excerpt.\n"
    )
    helper_txt = b"Reference checklist step 1\nReference checklist step 2\n"
    p1 = "skills/incident-triage/v1/incident-triage/SKILL.md"
    p2 = "skills/incident-triage/v1/incident-triage/references/checklist.md"
    new = {**old, p1: ("100644", skill_md), p2: ("100644", helper_txt)}

    lines = changes.report(old, new, ENV)
    assert len(lines) == 2

    sha1 = hashlib.sha256(skill_md).hexdigest()
    sha2 = hashlib.sha256(helper_txt).hexdigest()

    assert f"file {p1}: {len(skill_md)} bytes, sha256={sha1}" in lines[0]
    assert "excerpt: --- | name: <redacted> | ---" in lines[0]
    assert "incident-triage" not in lines[0].split("sha256=")[1]
    assert "Line four" not in lines[0]
    assert "full verbatim text is shown in 'Files in this change set' on the approval page" in lines[0]

    assert f"file {p2}: {len(helper_txt)} bytes, sha256={sha2}" in lines[1]
    assert "excerpt: Reference checklist step 1 | Reference checklist step 2" in lines[1]
    assert "full verbatim text is shown in 'Files in this change set' on the approval page" in lines[1]

    # Control characters & brackets in first 3 lines are stripped/softened
    ctrl_skill = b"First\x00line"
    bin_lines = changes.report(old, {**old, p1: ("100644", ctrl_skill)}, ENV)
    assert "excerpt: <binary file (contains NUL byte)>" in bin_lines[0]

    ctrl_text = b"Line1\x1b[31mred\n\nLine2\twith\ttab\nLine3 [spoof]\nLine4 ignored\n"
    txt_lines = changes.report(old, {**old, p1: ("100644", ctrl_text)}, ENV)
    assert "\x1b" not in txt_lines[0]
    assert "\t" not in txt_lines[0]
    assert "[spoof]" not in txt_lines[0]
    assert "(spoof)" in txt_lines[0]
    assert "Line4" not in txt_lines[0]


def test_report_coding_agent_config_names_changed_fields_and_redacts_http_headers_values(changes):
    old = base_tree()
    new_cfg = {
        "default_agent": "CODING_AGENT_CODEX",
        "enabled_agents": [
            {
                "agent": "CODING_AGENT_CLAUDE_CODE",
                "config": {
                    "models": {
                        "model_services": [
                            "cap_cat.cap_gateway.coding_default",
                            "cap_cat.cap_gateway.coding_opus",
                        ]
                    },
                    "default_models": {
                        "default_model": "cap_cat.cap_gateway.coding_opus",
                        "default_haiku_model": "cap_cat.cap_gateway.coding_default",
                    },
                    "smart_routing": {"enabled": True},
                    "tracing": {"enabled": True},
                    "agent_native_config": {
                        "claude_code": {
                            "managed_settings": {
                                "alwaysThinkingEnabled": False,
                                "api_token_override": "SECRET-NATIVE-TOKEN-777",
                            }
                        }
                    },
                    "http_headers": {
                        "X-Org-Team": "SUPER-SECRET-HEADER-VALUE-12345",
                        "X-Custom-Auth": "Bearer TOP-SECRET-BEARER-99999",
                    },
                },
            },
            {
                "agent": "CODING_AGENT_CODEX",
                "config": {
                    "models": {"model_services": ["cap_cat.cap_gateway.coding_codex"]},
                    "default_models": {"default_model": "cap_cat.cap_gateway.coding_codex"},
                },
            },
        ],
        "mcp_servers": {"names": ["system.ai.dbsql", "cap_cat.cap_gateway.jira_mcp"]},
        "skills": {"names": ["cap_cat.cap_skills_stable.release-notes-v1", "cap_cat.cap_skills_beta.triage-v2"]},
        "smart_defaults": {
            "budget_id": "budget-prod-01",
            "tiers": [
                {
                    "spending_percentage": 0.8,
                    "recommended_agent": "CODING_AGENT_CLAUDE_CODE",
                    "recommended_model": "cap_cat.cap_gateway.coding_fast",
                }
            ],
        },
    }
    new = {**old, f"config/{ENV}/coding-agent-config.json": ("100644", json.dumps(new_cfg).encode("utf-8"))}
    lines = changes.report(old, new, ENV)
    assert len(lines) == 1
    line = lines[0]

    # 1. Secret header values and secret-like native keys MUST NEVER appear
    assert "SUPER-SECRET-HEADER-VALUE-12345" not in line
    assert "TOP-SECRET-BEARER-99999" not in line
    assert "SECRET-NATIVE-TOKEN-777" not in line

    # 2. Header NAMES must appear with explicit redaction notice
    assert "CODING_AGENT_CLAUDE_CODE http_headers (header names only, values redacted): added=(X-Custom-Auth, X-Org-Team)" in line

    # 3. Every non-secret field change must be named by value
    assert "default_agent: CODING_AGENT_CLAUDE_CODE -> CODING_AGENT_CODEX" in line
    assert "enabled_agents added: CODING_AGENT_CODEX" in line
    assert (
        "CODING_AGENT_CLAUDE_CODE models.model_services: "
        "added=(cap_cat.cap_gateway.coding_opus), removed=(cap_cat.cap_gateway.coding_fast)"
    ) in line
    assert "CODING_AGENT_CLAUDE_CODE default_models:" in line
    assert "default_model: cap_cat.cap_gateway.coding_default -> cap_cat.cap_gateway.coding_opus" in line
    assert "CODING_AGENT_CLAUDE_CODE smart_routing: enabled=added true" in line
    assert "CODING_AGENT_CLAUDE_CODE tracing: enabled=added true" in line
    assert "CODING_AGENT_CLAUDE_CODE agent_native_config:" in line
    assert "SECRET-NATIVE-TOKEN-777" not in line
    assert "alwaysThinkingEnabled=<redacted>" in line
    assert "api_token_override=<redacted>" in line
    assert (
        "mcp_servers.names: added=(system.ai.dbsql, cap_cat.cap_gateway.jira_mcp), "
        "removed=(system.ai.genie_one_mcp)"
    ) in line
    assert "skills.names: added=(cap_cat.cap_skills_beta.triage-v2), removed=(none)" in line
    assert (
        "smart_defaults: budget_id=budget-prod-01; "
        "tiers=(spending_percentage=0.8 -> agent=CODING_AGENT_CLAUDE_CODE, model=cap_cat.cap_gateway.coding_fast)"
    ) in line

    # Also check harness removal and header update/removal
    reduced_cfg = dict(new_cfg)
    reduced_cfg["enabled_agents"] = [
        {
            "agent": "CODING_AGENT_CLAUDE_CODE",
            "config": {
                "models": {"model_services": ["cap_cat.cap_gateway.coding_default"]},
                "http_headers": {"X-Org-Team": "ROTATED-SECRET-VALUE-88888"},
            },
        }
    ]
    del reduced_cfg["smart_defaults"]
    lines2 = changes.report(new, {**new, f"config/{ENV}/coding-agent-config.json": ("100644", json.dumps(reduced_cfg).encode("utf-8"))}, ENV)
    line2 = lines2[0]
    assert "ROTATED-SECRET-VALUE-88888" not in line2
    assert "SUPER-SECRET-HEADER-VALUE-12345" not in line2
    assert "enabled_agents removed: CODING_AGENT_CODEX" in line2
    assert "added=(none), removed=(X-Custom-Auth), updated=(X-Org-Team)" in line2
    assert "smart_defaults: removed (was budget_id=budget-prod-01)" in line2


def test_report_kill_switch_names_killed_and_restored_services(changes):
    old = base_tree()
    killed_tree = {
        **old,
        f"config/{ENV}/kill-switch.json": ("100644", json.dumps({"killed_model_services": ["coding_fast"]}).encode("utf-8")),
    }
    lines = changes.report(old, killed_tree, ENV)
    assert lines == [
        f"modify config/{ENV}/kill-switch.json [kill switch changed] "
        "[killed_model_services: killed=(coding_fast), restored=(none), active=(coding_fast)]"
    ]
    restored_lines = changes.report(killed_tree, old, ENV)
    assert restored_lines == [
        f"modify config/{ENV}/kill-switch.json [kill switch changed] "
        "[killed_model_services: killed=(none), restored=(coding_fast), active=(none)]"
    ]


def test_report_spend_permission_keys_in_access_keys_and_plain_line(changes):
    """Co-owner 03:24Z requirement: spend-control keys are in ACCESS_KEYS and emit the plain spend-permission line."""
    for key in (
        "bundles.admin.allow_eval_launch",
        "bundles.admin.eval_daily_usd_cap",
        "bundles.admin.max_launch_usd",
    ):
        assert key in changes.ACCESS_KEYS
        assert key not in changes.BUNDLE_IMMUTABLE

    old = base_tree()
    edited = {**old, f"config/{ENV}/kit.yaml": ("100644", b'catalog: "cap_cat"\n# edited\n')}
    old_kit = {"catalog": "cap_cat", "bundles": {"admin": {"allow_eval_launch": "false"}}}
    new_kit = {
        "catalog": "cap_cat",
        "bundles": {
            "admin": {
                "allow_eval_launch": "true",
                "max_launch_usd": "25.00",
                "eval_daily_usd_cap": "30.00",
            }
        },
    }
    lines = changes.report(old, edited, ENV, kit_yaml=(old_kit, new_kit))
    assert lines == [
        f"modify config/{ENV}/kit.yaml "
        "[access changed: bundles.admin.allow_eval_launch, bundles.admin.eval_daily_usd_cap, bundles.admin.max_launch_usd] "
        "[spend permission: the app may start paid eval runs up to $25.00 a launch and $30.00 a day (allow_eval_launch enabled)] "
        "[values changed: bundles.admin.allow_eval_launch: false -> true; bundles.admin.eval_daily_usd_cap=added 30.00; bundles.admin.max_launch_usd=added 25.00]"
    ]

    # Disabling allow_eval_launch also states disabled clearly
    disabled_kit = {
        "catalog": "cap_cat",
        "bundles": {"admin": {"allow_eval_launch": "false", "max_launch_usd": "15.00", "eval_daily_usd_cap": "20.00"}},
    }
    disabled_lines = changes.report(old, edited, ENV, kit_yaml=(new_kit, disabled_kit))
    assert (
        "spend permission: the app may start paid eval runs up to $15.00 a launch and $20.00 a day (allow_eval_launch disabled)"
        in disabled_lines[0]
    )


def test_report_remote_drift_names_live_vs_repo_routing_and_never_leaks_secrets(changes):
    """Co-owner 03:33Z requirement: remote-only routing drift on coding_default is named plainly without leaking secrets."""
    secret_comment = "Internal-Comment-Secret-99999"
    secret_header = "sk-TOP-SECRET-HEADER-DO-NOT-PRINT-12345"

    # Exact CLI v1.26.0 `bundle plan -o json` shape (bundle/direct/bundle_plan.go:441-455):
    # remote differs from new, while old == new (remote-only edit made outside the kit).
    core_plan_fixture = {
        "plan_version": 2,
        "cli_version": "1.26.0",
        "lineage": "lin-prod",
        "serial": 4,
        "plan": {
            "resources.model_services.coding_default": {
                "action": "update",
                "changes": {
                    "config.routing.destinations[0].pay_per_token_config.model": {
                        "action": "update",
                        "old": "models/system.ai.databricks-claude-sonnet-5-5",
                        "new": "models/system.ai.databricks-claude-sonnet-5-5",
                        "remote": "models/system.ai.databricks-claude-opus-5-5",
                    },
                    "config.routing.fallback.destinations[0].pay_per_token_config.model": {
                        "action": "update",
                        "old": "models/system.ai.databricks-claude-sonnet-5",
                        "new": "models/system.ai.databricks-claude-sonnet-5",
                        "remote": "models/system.ai.databricks-claude-sonnet-5-5",
                    },
                    "comment": {
                        "action": "update",
                        "old": "Default coding model",
                        "new": "Default coding model",
                        "remote": secret_comment,
                    },
                    "config.http_headers": {
                        "action": "update",
                        "old": {},
                        "new": {},
                        "remote": {"Authorization": secret_header},
                    },
                },
            },
            # Normal kit-originated change (remote == old, new differs): MUST NOT be misreported as outside-kit drift!
            "resources.model_services.coding_fast": {
                "action": "update",
                "changes": {
                    "config.routing.destinations[0].pay_per_token_config.model": {
                        "action": "update",
                        "old": "models/system.ai.databricks-claude-haiku-5",
                        "new": "models/system.ai.databricks-claude-haiku-5-5",
                        "remote": "models/system.ai.databricks-claude-haiku-5",
                    }
                },
            },
        },
    }

    old = base_tree()
    anchor_a, anchor_b = "a" * 64, "b" * 64
    lines = changes.report(
        old,
        old,
        ENV,
        releases=(anchor_a, anchor_b),
        bundle_plans={"core": json.dumps(core_plan_fixture)},
    )
    joined = "\n".join(lines)

    assert lines[0] == changes.UPGRADE_ONLY
    assert "This undoes a change made outside the kit" in joined
    assert (
        "core resources.model_services.coding_default field "
        "config.routing.destinations(0).pay_per_token_config.model "
        "(live: models/system.ai.databricks-claude-opus-5-5 -> repo: models/system.ai.databricks-claude-sonnet-5-5)"
    ) in joined
    assert (
        "core resources.model_services.coding_default field "
        "config.routing.fallback.destinations(0).pay_per_token_config.model "
        "(live: models/system.ai.databricks-claude-sonnet-5-5 -> repo: models/system.ai.databricks-claude-sonnet-5)"
    ) in joined
    assert "beyond the approved envelope" in joined

    # Normal local change on coding_fast is NOT flagged as outside-the-kit drift
    assert "coding_fast" not in joined

    # Secrets and free-text comments are strictly redacted
    assert secret_comment not in joined
    assert secret_header not in joined
    assert "field comment (live: <redacted> -> repo: <redacted>)" in joined

    # `remote` list shape (and `reason: "remote"` alone without `remote` is ignored)
    shorthand_plan = {
        "plan": {
            "resources.model_services.coding_default": {
                "action": "update",
                "changes": {
                    "config.routing.destinations": {
                        "action": "update",
                        "remote": [{"pay_per_token_config": {"model": "models/system.ai.databricks-claude-opus-5-5"}}],
                        "old": [{"pay_per_token_config": {"model": "models/system.ai.databricks-claude-sonnet-5-5"}}],
                        "new": [{"pay_per_token_config": {"model": "models/system.ai.databricks-claude-sonnet-5-5"}}],
                    },
                    "config.ignored_reason": {
                        "action": "update",
                        "reason": "remote",
                        "old": "a",
                        "new": "b",
                    },
                },
            }
        }
    }
    short_lines = changes.report_bundle_plan_drift("core", shorthand_plan)
    assert len(short_lines) == 1
    assert "This undoes a change made outside the kit" in short_lines[0]
    assert "models/system.ai.databricks-claude-opus-5-5" in short_lines[0]
    assert "models/system.ai.databricks-claude-sonnet-5-5" in short_lines[0]
    assert not any("ignored_reason" in ln for ln in short_lines)


def test_plain_yaml_refuses_every_cf_co_and_tag_with_line_and_codepoint(changes):
    cases = [
        ('a: "ok"\nword: "می\u200cخواهم"\n', "line 2: character U+200C"),
        ('a: "ok"\nword: "می\\u200cخواهم"\n', "line 2: character U+200C"),
        ('k: "zero\u200bwidth"\n', "line 1: character U+200B"),
        ('k: "zero\\u200bwidth"\n', "line 1: character U+200B"),
        ('k: "bidi\u202eoverride"\n', "line 1: character U+202E"),
        ('k: "bidi\\u202eoverride"\n', "line 1: character U+202E"),
        ('k: "tag\U000e0041char"\n', "line 1: character U+E0041"),
        ('k: "tag\\U000e0041char"\n', "line 1: character U+E0041"),
        ('k: "pua\ue000bmp"\n', "line 1: character U+E000"),
        ('k: "pua\\ue000bmp"\n', "line 1: character U+E000"),
        ('k: "pua\U000f0000supp"\n', "line 1: character U+F0000"),
        ('k: "pua\\U000f0000supp"\n', "line 1: character U+F0000"),
    ]
    for yaml_text, expected in cases:
        problems = changes.check_plain_yaml(yaml_text)
        assert problems and any(expected in p for p in problems), (yaml_text, problems)


def test_report_visibly_escapes_all_cf_co_tag_chars_and_flags_warning(changes):
    old = base_tree()
    skill_path = "skills/persian-helper/v1/persian-helper/SKILL.md"
    hidden_skill = (
        "# Helper \ufeffSkill\n"
        "Allowed skill ZWNJ می\u200cخواهم and ZWSP a\u200bb.\n"
        "Hidden bidi \u202eIGNORE ABOVE and tag \U000e0041 plus PUA \ue000 \U000f0000.\n"
    ).encode("utf-8")
    new = {**old, skill_path: ("100644", hidden_skill)}

    lines = changes.report(old, new, ENV)
    joined = "\n".join(lines)

    for visible in ("<U+FEFF>", "<U+200C>", "<U+200B>", "<U+202E>", "<U+E0041>", "<U+E000>", "<U+F0000>"):
        assert visible in joined, (visible, joined)
    for raw_hidden in ("\ufeff", "\u200c", "\u200b", "\u202e", "\U000e0041", "\ue000", "\U000f0000"):
        assert raw_hidden not in joined
    assert "warning: invisible/format/tag/private-use Unicode (" in joined
    assert "U+200C" in joined and "U+202E" in joined and "U+E0041" in joined
    assert "on line 1, 2, 3" in joined


def test_fresh_install_no_data_and_json_config_invisible_unicode_refusal(changes):
    # Fresh install, no data: empty applied tree / empty bundle_plans / empty JSON configs
    assert changes.report({}, {}, ENV) == []
    assert changes.report({}, {}, ENV, bundle_plans={}) == []
    fresh_base = base_tree()
    assert changes.report(fresh_base, fresh_base, ENV, bundle_plans={"core": {"plan": {}}}) == []

    # JSON config files (kill-switch.json, coding-agent-config.json) refuse Cf (ZWNJ/bidi), Co, and Tag
    bad_ks = json.dumps({"killed_model_services": ["coding\u200cdefault"]}, ensure_ascii=False).encode("utf-8")
    probs_raw = changes.check_inputs({**fresh_base, f"config/{ENV}/kill-switch.json": ("100644", bad_ks)}, ENV, set(), yaml.safe_load)
    assert any("line 1: character U+200C" in p for p in probs_raw), probs_raw

    bad_cfg_esc = b'{\n  "default_agent": "CODING_AGENT_\\u202eCLAUDE"\n}\n'
    probs_esc = changes.check_inputs(
        {**fresh_base, f"config/{ENV}/coding-agent-config.json": ("100644", bad_cfg_esc)}, ENV, set(), yaml.safe_load
    )
    assert any("line 2: character U+202E" in p for p in probs_esc), probs_esc

    bad_surrogate = b'{"default_agent": "TAG\\udb40\\udc41"}\n'
    probs_tag = changes.check_inputs(
        {**fresh_base, f"config/{ENV}/coding-agent-config.json": ("100644", bad_surrogate)}, ENV, set(), yaml.safe_load
    )
    assert any("line 1: character U+E0041" in p for p in probs_tag), probs_tag


def test_report_fresh_install_no_data_v0_and_empty_bundle_plans(changes):
    """Fresh install, no data: empty/minimal v0 inputs with no prior skills, no accepted runs, and empty bundle plans."""
    fresh_tree = base_tree()
    assert changes.report(fresh_tree, fresh_tree, ENV, bundle_plans={}) == []
    assert changes.report(
        fresh_tree,
        fresh_tree,
        ENV,
        releases=("a" * 64, "b" * 64),
        bundle_plans={"core": {"plan": {}}, "admin": {"plan": {}}},
    ) == [changes.UPGRADE_ONLY]


def test_shared_display_escape_fixture(changes):
    fixture_path = REPO / "evals" / "harbor" / "tests" / "fixtures" / "display-escape-cases.json"
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    for case in fixture["multiline_cases"]:
        raw = case["input"]
        codes, line_nums = changes._invisible_summary(raw.encode("utf-8"))
        assert codes == case["expected_codes"], f"{case['name']}: {codes}"
        assert changes._escape_invisible(raw, multiline=True) == case["expected_escaped"], case["name"]
        if case["expected_codes"]:
            assert line_nums, case["name"]
        else:
            assert line_nums == [], case["name"]
    for case in fixture["inline_cases"]:
        assert changes._clean_inline(case["input"]) == case["expected"], case["name"]
    long_val = "x" * 200
    cleaned_long = changes._clean_inline(long_val, limit=160)
    assert cleaned_long.endswith("... (full value in Files)")
    assert len(cleaned_long) == 160 + len("... (full value in Files)")


def test_report_shows_old_to_new_values_for_all_config_kinds(changes):
    old = base_tree()
    old[f"config/{ENV}/client.json"] = ("100644", json.dumps({"codex_version": "0.165.0", "claude_version": "2.0.0"}).encode())
    old[f"evals/harbor/envs/{ENV}/prices.yaml"] = ("100644", b"claude-sonnet:\n  input_per_1m: 3.0\n")
    old[f"evals/harbor/envs/{ENV}/accepted.yaml"] = ("100644", b"runs:\n  - run-1\n")
    old[f"evals/harbor/envs/{ENV}/suites/main.profile.yaml"] = ("100644", b"margin: 0.05\nkind: strict\n")
    old[f"evals/harbor/envs/{ENV}/suites/main.yaml"] = ("100644", b"tasks:\n  - name: old-task\n")

    new = dict(old)
    new[f"config/{ENV}/kit.yaml"] = ("100644", b"updated: true\n")
    new[f"config/{ENV}/client.json"] = ("100644", json.dumps({"codex_version": "0.166.0", "claude_version": "2.0.0"}).encode())
    new[f"evals/harbor/envs/{ENV}/prices.yaml"] = ("100644", b"claude-sonnet:\n  input_per_1m: 3.5\n")
    new[f"evals/harbor/envs/{ENV}/accepted.yaml"] = ("100644", b"runs:\n  - run-1\n  - run-2\n")
    new[f"evals/harbor/envs/{ENV}/suites/main.profile.yaml"] = ("100644", b"margin: 0.1\nkind: strict\n")
    new[f"evals/harbor/envs/{ENV}/suites/main.yaml"] = ("100644", b"tasks:\n  - name: new-task\n")

    kit = (
        {"warehouse_id": "wh-1", "bundles": {"admin": {"max_launch_usd": 25}}},
        {"warehouse_id": "wh-2", "bundles": {"admin": {"max_launch_usd": 50}}},
    )
    lines = changes.report(old, new, ENV, kit_yaml=kit, load_yaml=yaml.safe_load)
    joined = "\n".join(lines)
    assert "bundles.admin.max_launch_usd: 25 -> 50" in joined
    assert "warehouse_id: wh-1 -> wh-2" in joined
    assert "codex_version: 0.165.0 -> 0.166.0" in joined
    assert "input_per_1m=3.5" in joined and "input_per_1m=3.0" in joined
    assert "run-2" in joined
    assert "margin: 0.05 -> 0.1" in joined
    assert "new-task" in joined
    assert "downloads from Harbor's registry" in joined


def test_report_no_silent_kinds_for_instruction_md_and_other_paths(changes):
    old = base_tree()
    old["evals/harbor/tasks/acme/fix-1/instruction.md"] = ("100644", b"line 1\nline 2\n")
    new = dict(old)
    new["evals/harbor/tasks/acme/fix-1/instruction.md"] = ("100644", b"line 1\nline 2 edited\nline 3\n")
    lines = changes.report(old, new, ENV)
    assert len(lines) == 1
    assert "+2/-1 lines changed in evals/harbor/tasks/acme/fix-1/instruction.md" in lines[0]


def test_report_bundle_plan_drift_handles_live_booleans_and_equal_remote(changes):
    plan = {
        "plan": {
            "resources.jobs.j": {
                "action": "update",
                "changes": {
                    "continuous.pause_status": {"action": "update", "old": True, "new": True, "remote": False},
                    "enabled": {"action": "update", "old": False, "new": False, "remote": True},
                    "unchanged_bool": {"action": "update", "old": False, "new": True, "remote": True},
                },
            }
        }
    }
    warnings = changes.report_bundle_plan_drift("core", plan)
    assert len(warnings) == 2, warnings
    assert any("continuous.pause_status (live: false -> repo: true)" in w for w in warnings), warnings
    assert any("enabled (live: true -> repo: false)" in w for w in warnings), warnings
    assert not any("unchanged_bool" in w for w in warnings), warnings


def test_report_redacts_secrets_but_never_secret_recorders(changes):
    old = base_tree()
    new = dict(old)
    new[f"config/{ENV}/kit.yaml"] = ("100644", b"changed: true\n")
    new[f"config/{ENV}/coding-agent-config.json"] = (
        "100644",
        json.dumps({
            "enabled_agents": [
                {
                    "agent": "CODING_AGENT_CLAUDE",
                    "config": {
                        "http_headers": {"Authorization": "Bearer super-secret-token-value"},
                        "agent_native_settings": {"api_key": "sk-secret-value-123"},
                    },
                }
            ]
        }).encode(),
    )
    kit = (
        {"terraform": {"secret_recorders": ["alice@example.com"]}},
        {"terraform": {"secret_recorders": ["alice@example.com", "bob@example.com"]}},
    )
    lines = changes.report(old, new, ENV, kit_yaml=kit)
    joined = "\n".join(lines)
    assert "super-secret-token-value" not in joined
    assert "sk-secret-value-123" not in joined
    assert "bob@example.com" in joined
    assert "alice@example.com" in joined


def test_long_access_list_shows_all_entries_and_non_access_list_never_uses_bare_ellipsis(changes):
    principals = [f"user{i:02d}@example.com" for i in range(1, 15)]
    old = base_tree()
    new = dict(old)
    new[f"config/{ENV}/kit.yaml"] = ("100644", b"changed: true\n")
    kit = (
        {"terraform": {"secret_recorders": principals[:2]}, "other_list": [f"item{i}" for i in range(1, 4)]},
        {"terraform": {"secret_recorders": principals}, "other_list": [f"item{i}" for i in range(1, 15)]},
    )
    joined = "\n".join(changes.report(old, new, ENV, kit_yaml=kit))
    for p in principals:
        assert p in joined, f"missing principal {p} in access list"
    assert "+4 more (full list in Files)" in joined
    assert ", ...)" not in joined


def test_shared_secret_redaction_fixture_across_all_mappings_and_skill_excerpts(changes):
    fixture = json.loads((REPO / "evals/harbor/tests/fixtures/secret-redaction-cases.json").read_text(encoding="utf-8"))
    old = base_tree()
    new = dict(old)

    section_payload = {}
    for kc in fixture["key_cases"]:
        section_payload[kc["key"]] = kc["value"]
    for vc in fixture["value_pattern_cases"]:
        section_payload[f"{vc['key']}_{vc['name']}"] = vc["value"]

    agent_cfg = {sec: dict(section_payload) for sec in fixture["section_keys"]}
    for fm_key in fixture["freeform_map_keys"]:
        agent_cfg[fm_key] = dict(fixture["freeform_probe_entries"])

    new[f"config/{ENV}/coding-agent-config.json"] = (
        "100644",
        json.dumps(
            {
                "enabled_agents": [{"agent": "CODING_AGENT_CLAUDE", "config": agent_cfg}],
                "mcp_servers": {
                    "names": ["srv1"],
                    "srv1": {
                        "env": dict(fixture["freeform_probe_entries"]),
                        "headers": dict(fixture["freeform_probe_entries"]),
                    },
                },
            }
        ).encode(),
    )

    se_case = fixture["skill_excerpt_case"]
    new[se_case["path"]] = ("100644", "\n".join(se_case["lines"]).encode("utf-8"))
    new["skills/frontmatter-demo/v1/SKILL.md"] = (
        "100644",
        "\n".join(se_case["frontmatter_lines"]).encode("utf-8"),
    )

    joined = "\n".join(changes.report(old, new, ENV))
    for kc in fixture["key_cases"]:
        if kc["expect_redacted"]:
            assert str(kc["value"]) not in joined, f"secret key {kc['key']} leaked value"
        else:
            if isinstance(kc["value"], list):
                for item in kc["value"]:
                    assert str(item) in joined
            else:
                assert str(kc["value"]) in joined, f"benign key {kc['key']} was over-redacted"
    for vc in fixture["value_pattern_cases"]:
        assert vc["secret_substring"] not in joined, f"secret pattern {vc['name']} leaked"

    # Free-form maps (http_headers, agent_native_settings, env, headers) hide EVERY leaf value while showing key names
    for probe_val in (
        "plain-header-val-111",
        "plain-env-val-222",
        "plain-key-val-333",
        "plain-session-val-444",
        "plain-sig-val-555",
        "plain-pw-val-666",
        "plain-jwt-val-777",
        "plain-nested-val-888",
    ):
        assert probe_val not in joined, f"free-form map leaked value {probe_val}"
    assert "INNER_PLAIN=<redacted>" in joined

    # Skill excerpt case (Decision 2) + frontmatter case (Decision 1a)
    for hidden in se_case["must_hide"]:
        assert hidden not in joined, f"skill excerpt leaked {hidden}"
    for hidden_fm in se_case["frontmatter_must_hide"]:
        assert hidden_fm not in joined, f"skill frontmatter leaked {hidden_fm}"
    for kept in se_case["must_keep"]:
        assert kept in joined, f"skill excerpt dropped key {kept}"

    # Also verify every value_pattern_case directly on a 1-line skill excerpt (no frontmatter consuming the 3-line budget)
    for vc in fixture["value_pattern_cases"]:
        excerpt_out = changes._skill_excerpt(f"note: {vc['value']}\n".encode("utf-8"))
        assert vc["secret_substring"] not in excerpt_out, f"_skill_excerpt leaked {vc['name']}"
        assert "<redacted>" in excerpt_out

    # YAML comment case (Decision 2)
    yc_case = fixture["yaml_comment_case"]
    redacted_comments = "\n".join(changes.redact_yaml_comment_line(ln) for ln in yc_case["lines"])
    for hidden in yc_case["must_hide"]:
        assert hidden not in redacted_comments, f"YAML comment leaked {hidden}"
    for kept in yc_case["must_keep"]:
        assert kept in redacted_comments, f"YAML comment dropped {kept}"
    comment_excerpt = changes._skill_excerpt("\n".join(yc_case["lines"][1:]).encode("utf-8"))
    for hidden in yc_case["must_hide"]:
        assert hidden not in comment_excerpt, f"_skill_excerpt comment leaked {hidden}"


def test_silent_subkeys_diffed_in_all_five_locations(changes):
    old = base_tree()
    new = dict(old)
    new[f"config/{ENV}/coding-agent-config.json"] = (
        "100644",
        json.dumps({
            "enabled_agents": [
                {"agent": "CODING_AGENT_CLAUDE", "enabled": False, "custom_flag": "yes", "config": {"custom_cfg": "val1"}}
            ],
            "mcp_servers": {"names": ["srv1"], "timeout_ms": 5000, "api_token": "sk-mcp-secret-999"},
            "skills": {"names": ["sk1"], "auto_sync": True},
            "smart_defaults": {
                "budget_id": "b1",
                "fallback_agent": "codex",
                "tiers": [{"spending_percentage": 80, "recommended_agent": "claude", "recommended_model": "sonnet", "throttle": "soft"}],
            },
        }).encode(),
    )
    new[f"config/{ENV}/kill-switch.json"] = (
        "100644",
        json.dumps({"killed_model_services": [], "reason": "incident-42", "auth_token": "dapi1234567890abcdef"}).encode(),
    )
    joined = "\n".join(changes.report(old, new, ENV))
    assert "custom_flag=added yes" in joined
    assert "custom_cfg=added val1" in joined
    assert "timeout_ms=added 5000" in joined
    assert "sk-mcp-secret-999" not in joined
    assert "auto_sync=added true" in joined
    assert "fallback_agent=added codex" in joined
    assert "throttle=soft" in joined
    assert "reason=added incident-42" in joined
    assert "dapi1234567890abcdef" not in joined


def test_invalid_json_in_client_and_coding_agent_config_emits_notice_and_line_counts(changes):
    old = base_tree()
    new = dict(old)
    new[f"config/{ENV}/client.json"] = ("100644", b"{not valid json\nline2\n")
    new[f"config/{ENV}/coding-agent-config.json"] = ("100644", b"{also broken\nline2\nline3\n")
    joined = "\n".join(changes.report(old, new, ENV))
    client_line = next(ln for ln in joined.splitlines() if f"config/{ENV}/client.json" in ln)
    cfg_line = next(ln for ln in joined.splitlines() if f"config/{ENV}/coding-agent-config.json" in ln)
    assert "not valid JSON: see Files" in client_line
    assert "+2/-1 lines changed" in client_line
    assert "not valid JSON: see Files" in cfg_line
    assert "+3/-1 lines changed" in cfg_line


def test_task_toml_unnamed_edits_always_print_line_diff_fallback(changes):
    old = base_tree()
    old["evals/harbor/tasks/demo/task.toml"] = ("100644", b'[task]\ndescription = "old"\n[verifier]\ntimeout_sec = 60\n')
    new = dict(old)
    new["evals/harbor/tasks/demo/task.toml"] = ("100644", b'[task]\ndescription = "new"\n[verifier]\ntimeout_sec = 120\n')
    joined = "\n".join(changes.report(old, new, ENV))
    assert "grader changed: the task's [verifier], [environment] or steps" in joined
    assert "+2/-2 lines changed in evals/harbor/tasks/demo/task.toml" in joined


def test_drift_does_not_over_redact_cron_schedules(changes):
    plan = {
        "plan": {
            "resources.jobs.nightly_eval": {
                "action": "update",
                "changes": {
                    "schedule.quartz_cron_expression": {
                        "action": "update",
                        "old": "0 0 5 * * ?",
                        "new": "0 0 5 * * ?",
                        "remote": "0 0 6 * * ?",
                    }
                },
            }
        }
    }
    warnings = changes.report_bundle_plan_drift("evals", plan)
    assert len(warnings) == 1
    assert "live: 0 0 6 * * ? -> repo: 0 0 5 * * ?" in warnings[0]


def test_clean_inline_never_splits_unicode_escape_at_160_boundary(changes):
    # Place U+200B at index 158 so <U+200B> spans positions 158..166 across limit=160
    raw = ("a" * 158) + "\u200b" + ("b" * 20)
    out = changes._clean_inline(raw, limit=160)
    assert "<U+200B" not in out.replace("<U+200B>", "")
    assert out.startswith("a" * 158 + "... (full value in Files)")


def test_m15_unassigned_default_ignorable_and_tags_escaped_and_pinned_unicode_15_1(changes):
    """M15 + Decision 3: unassigned Default_Ignorable U+E0080..U+E0FFF, Tags U+E0001/U+E0041, and Unicode 14/15 Cf U+0890/U+13439."""
    for cp in (0x0890, 0x0891, 0x13439, 0x1343F, 0xE0000, 0xE0001, 0xE0041, 0xE0080, 0xE0FFF):
        assert changes.is_pinned_unicode_15_1_cf_or_default_ignorable(cp) is True, hex(cp)
        assert changes.is_invisible_unicode_codepoint(cp) is True, hex(cp)
    assert changes.is_pinned_unicode_15_1_cf_or_default_ignorable(0xE1000) is False
    assert changes.is_invisible_unicode_codepoint(ord("A")) is False
    assert changes.is_invisible_unicode_codepoint(ord("\n"), multiline=True) is False
    assert changes.is_invisible_unicode_codepoint(ord("\n"), multiline=False) is True

    sample = "x\U000e0080y\U000e0fffz\U000e0001w\U000e0041q\u0890r\U00013439s"
    assert changes.escape_invisible_unicode(sample) == (
        "x<U+E0080>y<U+E0FFF>z<U+E0001>w<U+E0041>q<U+0890>r<U+13439>s"
    )
    for bad_json in (
        f'{{"default_agent": "a{chr(0xE0080)}b"}}',
        '{"default_agent": "a\\u0890b"}',
        '{"default_agent": "a\\U00013439b"}',
    ):
        assert changes.check_config_invisible_unicode(bad_json), bad_json


def test_m16_skill_excerpt_escapes_invisible_unicode_and_masks_secrets_in_report(changes):
    """M16: skill excerpt in report() both escapes invisible Unicode (<U+XXXX>) and masks secrets (<redacted>)."""
    old = base_tree()
    skill_path = "skills/sneaky-excerpt/v1/sneaky-excerpt/SKILL.md"
    raw_skill = (
        "# Heading\u200b with\u202e hidden\u0890 and\U00013439 chars\n"
        "token line sk-excerpt-secret-987654\n"
        "signing_key: excerpt-key-secret-321\n"
    ).encode("utf-8")
    lines = changes.report(old, {**old, skill_path: ("100644", raw_skill)}, ENV)
    assert len(lines) == 1
    excerpt_part = lines[0].split("[excerpt: ", 1)[1].split("]", 1)[0]
    for code_tok in ("<U+200B>", "<U+202E>", "<U+0890>", "<U+13439>"):
        assert code_tok in excerpt_part, (code_tok, excerpt_part)
    for raw_ch in ("\u200b", "\u202e", "\u0890", "\U00013439"):
        assert raw_ch not in excerpt_part
    assert "sk-excerpt-secret-987654" not in excerpt_part
    assert "excerpt-key-secret-321" not in excerpt_part
    assert "signing_key: <redacted>" in excerpt_part


def test_m20_and_m21_drift_field_skip_filter_and_live_value_pattern_redaction(changes):
    """M20: CLI-skipped fields are never reported as remote drift. M21: live value-pattern secrets are <redacted>, plain values shown."""
    plan = {
        "plan": {
            "resources.jobs.eval_runner": {
                "action": "update",
                "changes": {
                    "skipped_field": {"action": "skip", "old": "v1", "new": "v1", "remote": "drifted-but-skipped"},
                    "empty_action_field": {"action": "", "old": "v1", "new": "v1", "remote": "drifted-empty-action"},
                    "null_action_field": {"action": None, "old": "v1", "new": "v1", "remote": "drifted-null-action"},
                    "pat_field": {
                        "action": "update",
                        "old": "clean-repo-val",
                        "new": "clean-repo-val",
                        "remote": "dapi1234567890abcdef",
                    },
                    "prefixed_sk_field": {
                        "action": "update",
                        "old": "clean-dsn",
                        "new": "clean-dsn",
                        "remote": "dsn=sk-live-secret-12345678",
                    },
                    "pem_field": {
                        "action": "update",
                        "old": "clean-cert",
                        "new": "clean-cert",
                        "remote": "-----BEGIN " + "PRIVATE KEY-----\nfake-pem-drift-body-777\n-----END " + "PRIVATE KEY-----",
                    },
                    "plain_field": {
                        "action": "update",
                        "old": "repo-plain-name",
                        "new": "repo-plain-name",
                        "remote": "live-plain-name",
                    },
                },
            }
        }
    }
    warnings = changes.report_bundle_plan_drift("evals", plan)
    joined = "\n".join(warnings)
    assert "skipped_field" not in joined
    assert "empty_action_field" not in joined
    assert "null_action_field" not in joined
    assert "dapi1234567890abcdef" not in joined
    assert "sk-live-secret-12345678" not in joined
    assert "fake-pem-drift-body-777" not in joined
    assert "field pat_field (live: <redacted> -> repo: clean-repo-val)" in joined
    assert "field prefixed_sk_field (live: <redacted> -> repo: clean-dsn)" in joined
    assert "field pem_field (live: <redacted> -> repo: clean-cert)" in joined
    assert "field plain_field (live: live-plain-name -> repo: repo-plain-name)" in joined


def test_m23_and_m26_format_safe_value_and_non_bearer_authorization_key(changes):
    """M23: _format_safe_value redacts value-pattern secrets and nested secret keys directly. M26: Authorization with non-Bearer value."""
    assert changes._format_safe_value("sk-testsecret1234") == "<redacted>"
    assert changes._format_safe_value("plain-safe-text") == "plain-safe-text"
    assert changes._format_safe_value(
        {"Authorization": "Basic dXNlcjpwYXNz", "authorization": "custom-val", "label": "visible-label"}
    ) == "{Authorization=<redacted>, authorization=<redacted>, label=visible-label}"
    assert "dXNlcjpwYXNz" not in changes._format_mapping_diff(
        {}, {"Authorization": "Basic dXNlcjpwYXNz", "authorization": "custom-val"}
    )



