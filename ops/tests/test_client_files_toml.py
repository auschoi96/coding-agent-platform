"""Tests for modules/client-files agent_native_config rendering, HCL TOML escaping, and install.sh verification."""

from __future__ import annotations

import copy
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
INSTALL_SH = REPO / "clients" / "install.sh"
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


def _extract_verify_codex_requirements_fn() -> str:
    """Extract verify_codex_requirements() verbatim from clients/install.sh so tests run the exact shipped check."""
    text = INSTALL_SH.read_text(encoding="utf-8")
    m = re.search(r"^verify_codex_requirements\(\) \{.*?^\}", text, flags=re.MULTILINE | re.DOTALL)
    assert m is not None, "verify_codex_requirements() not found in clients/install.sh"
    return m.group(0)


def _run_install_sh_verify_codex_requirements(toml_path: Path) -> subprocess.CompletedProcess[str]:
    fn = _extract_verify_codex_requirements_fn()
    script = f'set -euo pipefail\ndie() {{ echo "$*" >&2; exit 1; }}\n{fn}\nverify_codex_requirements "$1" "test"\n'
    return subprocess.run(["/bin/bash", "-c", script, "_", str(toml_path)], text=True, capture_output=True, check=False)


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


def test_codex_requirements_two_point_disjoint_merge_and_install_sh_verify(tmp_path: Path) -> None:
    """§6.2: disjoint top-level + depth 1-3 tables merge cleanly and pass clients/install.sh verify_codex_requirements verbatim."""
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

    # Verbatim clients/install.sh verify_codex_requirements awk check MUST exit 0
    out_toml = tmp_path / "requirements.toml"
    out_toml.write_text(rendered, encoding="utf-8")
    res = _run_install_sh_verify_codex_requirements(out_toml)
    assert res.returncode == 0, f"install.sh verify_codex_requirements failed: {res.stderr}\n{rendered}"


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


def _extract_install_sh_fns(*names: str) -> str:
    """Extract top-level bash functions verbatim from clients/install.sh."""
    text = INSTALL_SH.read_text(encoding="utf-8")
    parts: list[str] = []
    for name in names:
        m = re.search(rf"^{re.escape(name)}\(\) \{{.*?^\}}", text, flags=re.MULTILINE | re.DOTALL)
        assert m is not None, f"{name}() not found in clients/install.sh"
        parts.append(m.group(0))
    return "\n".join(parts)


def test_install_sh_verify_codex_config_passes_rejects_and_skips(tmp_path: Path) -> None:
    """Pre-write CODEX_HOME check: passes on rc 0, drops all /etc/codex/* with exact notice on rc 1, skips when missing/broken."""
    fns = _extract_install_sh_fns("filter_not_prefix", "verify_codex_config", "write_policies")

    def _run_case(case_name: str, codex_script: str | None) -> subprocess.CompletedProcess[str]:
        case_dir = tmp_path / case_name
        local_bin = case_dir / "local" / "bin"
        stage = case_dir / "stage"
        (stage / "codex").mkdir(parents=True)
        local_bin.mkdir(parents=True)
        (stage / "codex" / "config.toml").write_text('model_reasoning_effort = "high"\n', encoding="utf-8")
        probe_log = case_dir / "probe.log"
        if codex_script is not None:
            codex_bin = local_bin / "codex"
            codex_bin.write_text(codex_script.format(probe_log=probe_log), encoding="utf-8")
            codex_bin.chmod(0o755)
        harness = f"""
set -euo pipefail
LOCAL="{case_dir / 'local'}"
STAGE="{stage}"
MODE=install
CODEX=0.166.0
P_DIGEST=deadbeef
P_WANTED="|/etc/claude-code/managed-settings.d/52-cap-agent-native.json|/etc/codex/config.toml|/etc/codex/requirements.toml"
P_CHANGED="|/etc/claude-code/managed-settings.d/52-cap-agent-native.json|/etc/codex/config.toml"
P_STALE="|/etc/codex/old.toml"
P_FOREIGN=""
log() {{ echo "LOG:$*"; }}
notify() {{ echo "NOTIFY:$*"; }}
notify_once() {{ echo "NOTIFY_ONCE:$1:$2:$3"; }}
say() {{ echo "SAY:$*"; }}
die() {{ echo "AFTER_WANTED=$P_WANTED"; echo "AFTER_CHANGED=$P_CHANGED"; echo "AFTER_STALE=$P_STALE"; echo "DIE:$*" >&2; exit 9; }}
machine_sudo() {{ echo "SUDO_CALLED" >&2; return 1; }}
{fns}
write_policies
echo "AFTER_WANTED=$P_WANTED"
echo "AFTER_CHANGED=$P_CHANGED"
echo "AFTER_STALE=$P_STALE"
"""
        return subprocess.run(["/bin/bash", "-c", harness], text=True, capture_output=True, check=False, timeout=15)

    # 1. Passing codex: check runs from empty cwd with CODEX_HOME containing config.toml, proceeds to machine_sudo
    res_ok = _run_case(
        "pass",
        """#!/usr/bin/env bash
if [ "${{1:-}}" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi
echo "ARGS=$* CWD_COUNT=$(ls -A | wc -l | tr -d ' ') HAS_CFG=$([ -f "$CODEX_HOME/config.toml" ] && echo 1 || echo 0)" > "{probe_log}"
exit 0
""",
    )
    assert "NOTIFY:" not in res_ok.stdout
    assert "SUDO_CALLED" in res_ok.stderr
    probe_txt = (tmp_path / "pass" / "probe.log").read_text(encoding="utf-8").strip()
    assert probe_txt == "ARGS=mcp list CWD_COUNT=0 HAS_CFG=1", probe_txt

    # 2. Failing codex with /tmp WARNING first + multi-line Caused by: block -> joins key name, skips WARNING, strips /tmp
    res_fail = _run_case(
        "fail",
        """#!/usr/bin/env bash
if [ "${{1:-}}" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi
echo 'WARNING: proceeding, even though we could not create PATH aliases under temporary dir "/tmp/probe"' >&2
echo 'Error: failed to load bootstrap configuration' >&2
echo '' >&2
echo 'Caused by:' >&2
echo '    invalid type: integer `42`, expected a string' >&2
echo '    in `model_reasoning_effort`' >&2
exit 1
""",
    )
    assert (
        "NOTIFY:the admin's Codex settings were rejected by Codex 0.166.0: "
        "invalid type: integer `42`, expected a string in `model_reasoning_effort`; kept the previous settings"
        in res_fail.stdout
    ), res_fail.stdout
    assert "WARNING:" not in res_fail.stdout
    assert "/tmp/" not in res_fail.stdout
    assert "AFTER_WANTED=|/etc/claude-code/managed-settings.d/52-cap-agent-native.json" in res_fail.stdout
    assert "AFTER_CHANGED=|/etc/claude-code/managed-settings.d/52-cap-agent-native.json" in res_fail.stdout
    assert "AFTER_STALE=\n" in res_fail.stdout

    # 2a. Numbered parse-error chain (int-over-i64, int-under-i64, 1e300): prefers entry 0 and strips <path>:L:C: prefix
    for tag, entry0, entry1, expected_substr in (
        (
            "fail_over_i64",
            '    0: /tmp/stage.123/codex-home.abc/config.toml:4:7: u64 value was too large',
            '    1: TOML parse error at line 4, column 7',
            "u64 value was too large",
        ),
        (
            "fail_under_i64",
            '    0: /tmp/stage.123/codex-home.abc/config.toml:4:9: invalid type: integer `-9223372036854775809` as i128, expected i64',
            '    1: TOML parse error at line 4, column 9',
            "invalid type: integer `-9223372036854775809` as i128",
        ),
        (
            "fail_1e300",
            '    0: /tmp/stage.123/codex-home.abc/config.toml:5:13: integer number overflowed',
            '    1: TOML parse error at line 5, column 13',
            "integer number overflowed",
        ),
    ):
        res_num = _run_case(
            tag,
            f"""#!/usr/bin/env bash
if [ "${{{{1:-}}}}" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi
echo 'WARNING: proceeding, even though we could not create PATH aliases under "/tmp"' >&2
echo 'Error: failed to load bootstrap configuration' >&2
echo '' >&2
echo 'Caused by:' >&2
echo '{entry0}' >&2
echo '{entry1}' >&2
echo '      |' >&2
echo '    4 | big = 999' >&2
exit 1
""",
        )
        assert expected_substr in res_num.stdout, f"{tag}: {res_num.stdout}"
        assert "TOML parse error at line" not in res_num.stdout, f"{tag}: {res_num.stdout}"
        assert "/tmp/" not in res_num.stdout, f"{tag}: {res_num.stdout}"
        assert "WARNING:" not in res_num.stdout, f"{tag}: {res_num.stdout}"

    # 2aa. Fallback when there is WARNING + non-Caused-by error: skips WARNING and uses first non-WARNING line
    res_fallback = _run_case(
        "fail_fallback",
        """#!/usr/bin/env bash
if [ "${{1:-}}" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi
echo 'WARNING: proceeding, even though we could not create PATH aliases under "/tmp"' >&2
echo 'Error: unknown variant `bogus`' >&2
exit 1
""",
    )
    assert (
        "NOTIFY:the admin's Codex settings were rejected by Codex 0.166.0: "
        "Error: unknown variant `bogus`; kept the previous settings"
        in res_fallback.stdout
    ), res_fallback.stdout
    assert "WARNING:" not in res_fallback.stdout

    # 2b. Failing codex when ONLY Codex files changed: returns 0 without calling machine_sudo or writing anything
    only_dir = tmp_path / "fail_codex_only"
    (only_dir / "stage" / "codex").mkdir(parents=True)
    (only_dir / "local" / "bin").mkdir(parents=True)
    (only_dir / "stage" / "codex" / "config.toml").write_text("model_reasoning_effort = 42\n", encoding="utf-8")
    cb = only_dir / "local" / "bin" / "codex"
    cb.write_text(
        "#!/usr/bin/env bash\n"
        'if [ "${1:-}" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi\n'
        "echo 'Error: bad type' >&2; exit 1\n",
        encoding="utf-8",
    )
    cb.chmod(0o755)
    res_only = subprocess.run(
        [
            "/bin/bash",
            "-c",
            f"""set -euo pipefail
LOCAL="{only_dir / 'local'}" STAGE="{only_dir / 'stage'}" MODE=install CODEX=0.166.0 P_DIGEST=abc
P_WANTED="|/etc/codex/config.toml|/etc/codex/requirements.toml"
P_CHANGED="|/etc/codex/config.toml|/etc/codex/requirements.toml"
P_STALE="" P_FOREIGN=""
log() {{ echo "LOG:$*"; }}
notify() {{ echo "NOTIFY:$*"; }}
notify_once() {{ echo "NOTIFY_ONCE:$1:$2:$3"; }}
say() {{ echo "SAY:$*"; }}
die() {{ echo "DIE:$*" >&2; exit 9; }}
machine_sudo() {{ echo "SUDO_CALLED" >&2; return 1; }}
{fns}
write_policies
""",
        ],
        text=True,
        capture_output=True,
        check=False,
        timeout=15,
    )
    assert res_only.returncode == 0, res_only.stdout + res_only.stderr
    assert "SUDO_CALLED" not in res_only.stderr
    assert (
        "NOTIFY:the admin's Codex settings were rejected by Codex 0.166.0: Error: bad type; kept the previous settings"
        in res_only.stdout
    )

    # 3. Missing codex binary: skips with log line, does not block
    res_missing = _run_case("missing", None)
    assert "LOG:skipping Codex config.toml check:" in res_missing.stdout
    assert "NOTIFY:" not in res_missing.stdout
    assert "SUDO_CALLED" in res_missing.stderr

    # 4. Broken codex binary (--version fails): skips with log line, does not block
    res_broken = _run_case("broken", "#!/usr/bin/env bash\nexit 127\n")
    assert "LOG:skipping Codex config.toml check:" in res_broken.stdout
    assert "NOTIFY:" not in res_broken.stdout
    assert "SUDO_CALLED" in res_broken.stderr
