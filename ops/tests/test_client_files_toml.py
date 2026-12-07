"""Tests for modules/client-files agent_native_config rendering, HCL TOML escaping, and the CI check of the published Codex files."""

from __future__ import annotations

import copy
import importlib.util
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

try:
    import tomllib
except ModuleNotFoundError:  # Python 3.10
    import tomli as tomllib

REPO = Path(__file__).resolve().parents[2]
CLIENT_FILES_DIR = REPO / "infra" / "terraform" / "workspace" / "modules" / "client-files"
STANDARD_REQ = REPO / "policies" / "codex" / "standard" / "requirements.toml"
DEV_CFG = REPO / "config" / "dev" / "coding-agent-config.json"
DEV_KIT = REPO / "config" / "dev" / "kit.yaml"
HOMEBREW_TERRAFORM = "/opt/homebrew/bin/terraform"


def _terraform_bin() -> str:
    tf = os.environ.get("TERRAFORM") or (
        HOMEBREW_TERRAFORM
        if os.path.isfile(HOMEBREW_TERRAFORM) and os.access(HOMEBREW_TERRAFORM, os.X_OK)
        else shutil.which("terraform")
    )
    if not tf:
        pytest.skip("terraform binary not found")
    return tf


def _tf_files(cfg_path: Path) -> dict[str, str]:
    cmd = [
        _terraform_bin(),
        f"-chdir={CLIENT_FILES_DIR}",
        "console",
        "-var=environment=dev",
        "-var=repo=../../../../..",
        f"-var=kit_file={DEV_KIT}",
        f"-var=config_file={cfg_path}",
    ]
    res = subprocess.run(cmd, input="jsonencode(local.files)\n", text=True, capture_output=True, check=True, timeout=30)
    return json.loads(json.loads(res.stdout.strip()))


_CMF_SPEC = importlib.util.spec_from_file_location("test_isolated_codex_managed_files_toml", REPO / "ops" / "cap_kit_ops" / "codex_managed_files.py")
assert _CMF_SPEC and _CMF_SPEC.loader
cmf = importlib.util.module_from_spec(_CMF_SPEC)
_CMF_SPEC.loader.exec_module(cmf)


def _base_dev_cfg() -> dict:
    return json.loads(DEV_CFG.read_text(encoding="utf-8"))


def test_absent_agent_native_config_omits_52_and_codex_config(tmp_path: Path) -> None:
    cfg_path = tmp_path / "cfg.json"
    cfg_path.write_text(json.dumps(_base_dev_cfg(), indent=2) + "\n", encoding="utf-8")
    files = _tf_files(cfg_path)
    assert "policies/claude/dev/managed-settings.d/52-cap-agent-native.json" not in files
    assert "policies/codex/dev/config.toml" not in files
    assert "policies/codex/dev/requirements.toml" in files
    # Zero-diff guarantee: with no agent_native_config, requirements.toml must end with a single newline
    # (no trailing blank line) and match the pre-agent_native_config template output byte-for-byte.
    req = files["policies/codex/dev/requirements.toml"]
    assert req.endswith("[feedback]\nenabled = false\n"), repr(req[-60:])
    assert not req.endswith("\n\n"), repr(req[-60:])
    assert "\n\n# MCP allowlist:" in req and "\n\n\n# MCP allowlist:" not in req
    # Cross-check against the exact expected pre-E13 rendering of dev's requirements.toml.
    tpl = (CLIENT_FILES_DIR / "templates" / "codex-requirements.toml.tftpl").read_text(encoding="utf-8")
    expected_baseline = (
        tpl.replace("${environment}", "dev")
        .replace("${admin_top}", "")
        .replace('%{ if admin_tables != "" ~}\n${admin_tables}%{ endif ~}\n', "")
    )
    expected_baseline = re.sub(
        r"%\{ for s in servers \}(.*?)%\{ endfor \}",
        lambda m: m.group(1).replace("${s}", "system-ai-genie_one_mcp"),
        expected_baseline,
        flags=re.DOTALL,
    )
    assert req == expected_baseline


def test_claude_52_dropin_renders_only_admin_managed_settings(tmp_path: Path) -> None:
    cfg = _base_dev_cfg()
    native = {
        "alwaysThinkingEnabled": False,
        "cleanupPeriodDays": 14,
        "permissions": {"deny": ["Bash(rm -rf:*)", "Read(//**/.env)"]},
        "env": {"ENABLE_PROMPT_CACHING_1H": "0", "CUSTOM_FLAG": "on"},
    }
    cfg["enabled_agents"][0]["config"]["agent_native_config"] = {"claude_code": {"managed_settings": native}}
    cfg_path = tmp_path / "cfg.json"
    cfg_path.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")

    files = _tf_files(cfg_path)
    rendered_52 = files["policies/claude/dev/managed-settings.d/52-cap-agent-native.json"]
    parsed_52 = json.loads(rendered_52)
    assert parsed_52 == native
    # UG/kit-owned gateway keys stay in 50-cap-gateway.json, never duplicated into 52-
    for forbidden in ("apiKeyHelper", "availableModels", "enforceAvailableModels", "modelPicker", "model"):
        assert forbidden not in parsed_52


def test_codex_config_adversarial_escaping_and_depth3_roundtrips_tomllib(tmp_path: Path) -> None:
    """§6.3: pure-HCL TOML serializer round-trips quotes, slashes, newlines, Unicode, quoted keys, and depth 1-3 tables."""
    adversarial_config = {
        "model_reasoning_effort": "high",
        "quotes_and_slashes": 'a "quoted" \\path\\to\\file\'s',
        "newlines_tabs_cr": "line1\nline2\tindented\r\nline3",
        "html_chars": "<tag attr=\"1\" & '2'>",
        "unicode_bmp_and_astral": "café 日本語 🚀 — test",
        "control_bs_ff": "a\bb\fc",
        "empty_str": "",
        "int_val": 42,
        "float_val": 3.14,
        "bool_true": True,
        "bool_false": False,
        "str_list": ['a"b', "c\\d", "e\nf", "🚀"],
        "nested_list": [[1, 2], ["x", "y"]],
        "key.with.dots": "dotted-top",
        'key with "quotes" and \\slash': "quoted-top",
        "history": {"persistence": "none", "max_bytes": 1048576},
        "features": {"fast_mode": True},
        "empty_table": {},
        "depth_mix": {
            "top_scalar": "before-subtable",
            "sub": {
                "sub_scalar": 7,
                "leaf": {
                    "deep_str": 'depth3 "escaped" \\ok 🚀',
                    "deep_arr": ["a", "b"],
                },
            },
        },
        "quoted.section": {
            "inner key": "val",
            "nested.sub": {"flag": True},
        },
    }
    cfg = _base_dev_cfg()
    cfg["enabled_agents"][1]["config"]["agent_native_config"] = {"codex": {"config": adversarial_config}}
    cfg_path = tmp_path / "cfg.json"
    cfg_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    files = _tf_files(cfg_path)
    rendered = files["policies/codex/dev/config.toml"]
    parsed = tomllib.loads(rendered)
    assert parsed == adversarial_config


def test_codex_requirements_two_point_disjoint_merge_and_pass_the_ci_check(tmp_path: Path) -> None:
    """§6.2: disjoint top-level + depth 1-3 tables merge cleanly and pass the published-file check (ops/cap_kit_ops/codex_managed_files.py)."""
    admin_reqs = {
        "allow_login_shell": False,
        "allow_appshots": False,
        "allowed_web_search_modes": ["disabled", "cached"],
        "additional_developer_instructions": 'escaped "quote" and \\slash café 🚀',
        "computer_use": {"allow_locked_computer_use": False},
        "browser_use": {"allow_history_access": False},
        "application": {
            "network": {
                "enabled": True,
                "domains": {"example_com": "allow"},
            },
        },
    }
    cfg = _base_dev_cfg()
    cfg["enabled_agents"][1]["config"]["agent_native_config"] = {"codex": {"requirements": copy.deepcopy(admin_reqs)}}
    cfg_path = tmp_path / "cfg.json"
    cfg_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    files = _tf_files(cfg_path)
    rendered = files["policies/codex/dev/requirements.toml"]
    parsed = tomllib.loads(rendered)

    # Every standard kit invariant remains intact and unweakened
    std = tomllib.loads(STANDARD_REQ.read_text(encoding="utf-8"))
    for k, v in std.items():
        if k == "mcp_servers":
            assert parsed["mcp_servers"] == {"system-ai-genie_one_mcp": {"identity": {"command": "ug"}}}
        else:
            assert parsed[k] == v, f"Kit requirement invariant {k!r} was modified!"

    # Every admin requirement appears with exact round-tripped value
    for k, v in admin_reqs.items():
        assert parsed[k] == v

    # The kit's invariant check of the published file (moved from clients/install.sh to config-check) MUST pass
    assert cmf.requirements_problems(rendered, "policies/codex/dev/requirements.toml") == [], rendered


@pytest.mark.parametrize("section", ["config", "requirements"])
def test_codex_depth4_table_fails_terraform_render_and_reports_problem(tmp_path: Path, section: str) -> None:
    """Depth > 3 tables MUST fail Terraform rendering (never silently drop) and populate codex_native_problems."""
    cfg = _base_dev_cfg()
    cfg["enabled_agents"][1]["config"]["agent_native_config"] = {
        "codex": {section: {"a": {"b": {"c": {"d": {"leaf": True}}}}}}
    }
    cfg_path = tmp_path / "cfg.json"
    cfg_path.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")

    base_cmd = [
        _terraform_bin(),
        f"-chdir={CLIENT_FILES_DIR}",
        "console",
        "-var=environment=dev",
        "-var=repo=../../../../..",
        f"-var=kit_file={DEV_KIT}",
        f"-var=config_file={cfg_path}",
    ]
    # 1. Evaluating local.files MUST fail loudly (never silently drop depth-4)
    res_files = subprocess.run(base_cmd, input="jsonencode(local.files)\n", text=True, capture_output=True, check=False, timeout=30)
    assert res_files.returncode != 0, f"Depth-4 table silently succeeded!\n{res_files.stdout}"
    combined = res_files.stdout + res_files.stderr
    assert "a.b.c.d" in combined and "depth (3)" in combined, combined

    # 2. local.codex_native_problems MUST report the offending path for workspace precondition
    res_prob = subprocess.run(
        base_cmd, input="jsonencode(local.codex_native_problems)\n", text=True, capture_output=True, check=True, timeout=30
    )
    problems = json.loads(json.loads(res_prob.stdout.strip().splitlines()[-1]))
    assert len(problems) == 1
    assert f"codex.{section}.a.b.c.d" in problems[0]


def _fake_codex(path: Path, script: str) -> Path:
    path.write_text(script, encoding="utf-8")
    path.chmod(0o755)
    return path


def test_published_codex_config_is_probed_in_the_pinned_codex_and_its_reason_reported(tmp_path: Path) -> None:
    """Moved from clients/install.sh (which no longer writes /etc/codex): `codex mcp list` with CODEX_HOME holding only the published
    config.toml, from an empty folder. A rejection names Codex's reason the way the installer did (Caused by, numbered chains, no
    WARNING lines, no probe or /tmp paths); a missing or broken Codex is a problem in CI, never a silent skip."""
    cfg = tmp_path / "config.toml"
    cfg.write_text('model_reasoning_effort = "high"\n', encoding="utf-8")
    version = 'if [ "${1:-}" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi\n'

    # 1. Codex loads it: the probe ran `mcp list` from an empty folder with CODEX_HOME holding the file
    probe_log = tmp_path / "probe.log"
    ok = _fake_codex(tmp_path / "codex-ok", "#!/usr/bin/env bash\n" + version
                     + f'echo "ARGS=$* CWD_COUNT=$(ls -A | wc -l | tr -d \' \') HAS_CFG=$([ -f "$CODEX_HOME/config.toml" ] && echo 1 || echo 0)" > "{probe_log}"\nexit 0\n')
    assert cmf.config_problems(cfg, ok) == []
    assert probe_log.read_text(encoding="utf-8").strip() == "ARGS=mcp list CWD_COUNT=0 HAS_CFG=1"

    # 2. A multi-line Caused by: joined, WARNING skipped, /tmp stripped
    fail = _fake_codex(tmp_path / "codex-fail", "#!/usr/bin/env bash\n" + version + """
echo 'WARNING: proceeding, even though we could not create PATH aliases under temporary dir "/tmp/probe"' >&2
echo 'Error: failed to load bootstrap configuration' >&2
echo '' >&2
echo 'Caused by:' >&2
echo '    invalid type: integer `42`, expected a string' >&2
echo '    in `model_reasoning_effort`' >&2
exit 1
""")
    [problem] = cmf.config_problems(cfg, fail, "policies/codex/dev/config.toml")
    assert problem == ("policies/codex/dev/config.toml is rejected by Codex 0.166.0: "
                       "invalid type: integer `42`, expected a string in `model_reasoning_effort`"), problem
    assert "WARNING:" not in problem and "/tmp/" not in problem

    # 2a. Numbered parse-error chains: entry 0, its <path>:L:C: prefix stripped
    for tag, entry0, entry1, expected in (
        ("over_i64", "    0: /tmp/stage.123/codex-home.abc/config.toml:4:7: u64 value was too large", "    1: TOML parse error at line 4, column 7", "u64 value was too large"),
        ("under_i64", "    0: /tmp/stage.123/codex-home.abc/config.toml:4:9: invalid type: integer `-9223372036854775809` as i128, expected i64",
         "    1: TOML parse error at line 4, column 9", "invalid type: integer `-9223372036854775809` as i128"),
        ("1e300", "    0: /tmp/stage.123/codex-home.abc/config.toml:5:13: integer number overflowed", "    1: TOML parse error at line 5, column 13", "integer number overflowed"),
    ):
        num = _fake_codex(tmp_path / f"codex-{tag}", "#!/usr/bin/env bash\n" + version + f"""
echo 'WARNING: proceeding, even though we could not create PATH aliases under "/tmp"' >&2
echo 'Error: failed to load bootstrap configuration' >&2
echo '' >&2
echo 'Caused by:' >&2
echo '{entry0}' >&2
echo '{entry1}' >&2
echo '      |' >&2
echo '    4 | big = 999' >&2
exit 1
""")
        [p] = cmf.config_problems(cfg, num)
        assert expected in p and "TOML parse error at line" not in p and "/tmp/" not in p and "WARNING:" not in p, (tag, p)

    # 2b. No Caused by: the first non-WARNING line
    fb = _fake_codex(tmp_path / "codex-fallback", "#!/usr/bin/env bash\n" + version
                     + """echo 'WARNING: proceeding, even though we could not create PATH aliases under "/tmp"' >&2\necho 'Error: unknown variant `bogus`' >&2\nexit 1\n""")
    assert cmf.config_problems(cfg, fb) == ["config.toml is rejected by Codex 0.166.0: Error: unknown variant `bogus`"]

    # 3. A missing Codex, and one whose --version fails, are problems (CI installs the pinned Codex first)
    assert "no pinned Codex" in cmf.config_problems(cfg, tmp_path / "absent")[0]
    broken = _fake_codex(tmp_path / "codex-broken", "#!/usr/bin/env bash\nexit 127\n")
    assert "can't run the pinned Codex" in cmf.config_problems(cfg, broken)[0]
