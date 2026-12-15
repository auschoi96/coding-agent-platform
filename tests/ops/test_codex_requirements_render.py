"""Tests for per-environment Codex requirements.toml rendering, invariants, and their check in CI (config-check)."""

from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
import textwrap
from pathlib import Path

import pytest

try:
    import tomllib
except ModuleNotFoundError:  # Python 3.10
    import tomli as tomllib

REPO = Path(__file__).resolve().parents[2]
_CMF_SPEC = importlib.util.spec_from_file_location("test_isolated_codex_managed_files", REPO / "ops" / "cap_kit_ops" / "codex_managed_files.py")
assert _CMF_SPEC and _CMF_SPEC.loader
cmf = importlib.util.module_from_spec(_CMF_SPEC)
_CMF_SPEC.loader.exec_module(cmf)
CLIENT_FILES_DIR = REPO / "infra" / "terraform" / "workspace" / "modules" / "client-files"
CLIENT_FIXTURES = REPO / "tests/terraform/workspace/modules/client-files/fixtures"
STANDARD_TOML = REPO / "policies" / "codex" / "standard" / "requirements.toml"
TEMPLATE_TFTPL = CLIENT_FILES_DIR / "templates" / "codex-requirements.toml.tftpl"
CONFIG_CHECK_YML = REPO / ".github" / "workflows" / "config-check.yml"
CLIENTS_TF = REPO / "infra" / "terraform" / "workspace" / "clients.tf"
HOMEBREW_TERRAFORM = "/opt/homebrew/bin/terraform"


def _resolve_terraform() -> str | None:
    env_tf = os.environ.get("TERRAFORM")
    if env_tf:
        return env_tf
    if os.path.isfile(HOMEBREW_TERRAFORM) and os.access(HOMEBREW_TERRAFORM, os.X_OK):
        return HOMEBREW_TERRAFORM
    return shutil.which("terraform")


def _terraform_bin() -> str:
    tf = _resolve_terraform()
    if not tf:
        pytest.skip("terraform binary not found on TERRAFORM, /opt/homebrew/bin/terraform, or PATH")
    return tf


def _tf_eval(expr: str, *, config_file: Path | None = None, kit_file: Path | None = None) -> object:
    cmd = [
        _terraform_bin(),
        f"-chdir={CLIENT_FILES_DIR}",
        "console",
        "-var=environment=dev",
        "-var=repo=../../../../..",
    ]
    if config_file is not None:
        cmd.append(f"-var=config_file={config_file}")
    if kit_file is not None:
        cmd.append(f"-var=kit_file={kit_file}")
    res = subprocess.run(
        cmd,
        input=f"jsonencode({expr})\n",
        text=True,
        capture_output=True,
        check=True,
        timeout=20,
    )
    # terraform console prints a JSON-encoded string literal for jsonencode(...)
    raw = res.stdout.strip()
    return json.loads(json.loads(raw))


def _non_mcp(data: dict) -> dict:
    return {k: v for k, v in data.items() if k != "mcp_servers"}


def test_resolve_terraform_order(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # 1. TERRAFORM env override wins over homebrew and PATH
    monkeypatch.setenv("TERRAFORM", "/custom/terraform")
    assert _resolve_terraform() == "/custom/terraform"

    # 2. Homebrew fallback when TERRAFORM is unset/empty
    monkeypatch.delenv("TERRAFORM", raising=False)
    monkeypatch.setattr(os.path, "isfile", lambda p: p == HOMEBREW_TERRAFORM)
    monkeypatch.setattr(os, "access", lambda p, m: p == HOMEBREW_TERRAFORM)
    monkeypatch.setattr(shutil, "which", lambda name: "/usr/local/bin/terraform")
    assert _resolve_terraform() == HOMEBREW_TERRAFORM

    # 3. PATH fallback when homebrew is absent
    monkeypatch.setattr(os.path, "isfile", lambda p: False)
    monkeypatch.setattr(os, "access", lambda p, m: False)
    assert _resolve_terraform() == "/usr/local/bin/terraform"

    # 4. None -> pytest.skip
    monkeypatch.setattr(shutil, "which", lambda name: None)
    assert _resolve_terraform() is None
    with pytest.raises(pytest.skip.Exception):
        _terraform_bin()


def test_standard_and_template_invariants_match() -> None:
    """Sync-pair: non-MCP security invariants in standard/requirements.toml and codex-requirements.toml.tftpl must not drift."""
    standard_data = tomllib.loads(STANDARD_TOML.read_text(encoding="utf-8"))

    # Render the template with zero MCP servers by stripping the HCL for-loop and optional admin blocks.
    tpl_text = TEMPLATE_TFTPL.read_text(encoding="utf-8")
    tpl_text = tpl_text.replace("${environment}", "standard").replace("${admin_top}", "")
    tpl_text = re.sub(r"%\{ if admin_tables != \"\" ~\}.*?%\{ endif ~\}", "", tpl_text, flags=re.DOTALL)
    tpl_no_mcp = re.sub(r"%\{ for s in servers \}.*?%\{ endfor \}", "", tpl_text, flags=re.DOTALL)
    template_data = tomllib.loads(tpl_no_mcp)

    assert _non_mcp(template_data) == _non_mcp(standard_data)

    # Also verify exact invariant keys are present and not accidentally dropped from both.
    assert standard_data["model_catalog_json"] == "/etc/codex/model-catalog.json"
    assert standard_data["allowed_approval_policies"] == ["untrusted", "on-request", "never"]
    assert standard_data["allowed_sandbox_modes"] == ["read-only", "workspace-write"]
    assert standard_data["allow_managed_hooks_only"] is True
    assert standard_data["allow_remote_control"] is False
    assert standard_data["check_for_update_on_startup"] is False
    assert standard_data["marketplaces"] == {"restrict_to_allowed_sources": True}
    assert standard_data["otel"] == {"metrics_exporter": "none"}
    assert standard_data["feedback"] == {"enabled": False}


def test_dev_rendered_requirements_round_trips_tomllib() -> None:
    files = _tf_eval("local.files")
    assert isinstance(files, dict)
    rendered = files["policies/codex/dev/requirements.toml"]
    parsed = tomllib.loads(rendered)
    standard = tomllib.loads(STANDARD_TOML.read_text(encoding="utf-8"))
    assert _non_mcp(parsed) == _non_mcp(standard)
    assert parsed["mcp_servers"] == {"system-ai-genie_one_mcp": {"identity": {"command": "ug"}}}


def test_two_mcp_and_zero_mcp_render_valid_toml() -> None:
    files_two = _tf_eval(
        "local.files",
        kit_file=CLIENT_FIXTURES / "kit-no-labels.yaml",
        config_file=CLIENT_FIXTURES / "config-two-mcp.json",
    )
    parsed_two = tomllib.loads(files_two["policies/codex/dev/requirements.toml"])
    assert parsed_two["mcp_servers"] == {
        "cat-cap_gateway-my_sql": {"identity": {"command": "ug"}},
        "system-ai-genie_one_mcp": {"identity": {"command": "ug"}},
    }

    files_none = _tf_eval(
        "local.files",
        kit_file=CLIENT_FIXTURES / "kit-no-labels.yaml",
        config_file=CLIENT_FIXTURES / "config-no-mcp.json",
    )
    parsed_none = tomllib.loads(files_none["policies/codex/dev/requirements.toml"])
    assert "mcp_servers" not in parsed_none
    standard = tomllib.loads(STANDARD_TOML.read_text(encoding="utf-8"))
    assert _non_mcp(parsed_none) == _non_mcp(standard)


def test_toml_key_injection_refused() -> None:
    problems = _tf_eval(
        "local.mcp_problems",
        kit_file=CLIENT_FIXTURES / "kit-no-labels.yaml",
        config_file=CLIENT_FIXTURES / "config-mcp-injection.json",
    )
    assert len(problems) == 1
    files = _tf_eval(
        "local.files",
        kit_file=CLIENT_FIXTURES / "kit-no-labels.yaml",
        config_file=CLIENT_FIXTURES / "config-mcp-injection.json",
    )
    assert "policies/codex/dev/requirements.toml" not in files



def _requirements_case(behavior: str) -> str:
    """The requirements.toml bodies the installer's tests used (moved with the check to ops/cap_kit_ops/codex_managed_files.py)."""
    valid_req = STANDARD_TOML.read_text(encoding="utf-8")
    if behavior == "valid":
        return valid_req
    elif behavior == "empty":
        return (
"")
    elif behavior == "whitespace":
        return (
"   \n\t\n")
    elif behavior == "missing_invariants":
        return (
'allow_remote_control = false\n[feedback]\nenabled = false\n')
    elif behavior == "missing_hooks_only":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            '[feedback]\nenabled = false\n'
        )
    elif behavior == "missing_approval_policies":
        return (
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n'
        )
    elif behavior == "danger_full_access":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write", "danger-full-access"]\n'
            'allow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n'
        )
    elif behavior == "hooks_only_false":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = false\n'
            '[feedback]\nenabled = false\n'
        )
    elif behavior == "missing_feedback":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
        )
    elif behavior == "feedback_enabled_true":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            '[other]\nenabled = false\n'
            '[feedback]\nenabled = true\n'
        )
    elif behavior == "hooks_under_table":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            '[x]\nallow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n'
        )
    elif behavior == "dup_hooks_only":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            'allow_managed_hooks_only = false\n'
            '[feedback]\nenabled = false\n'
        )
    elif behavior == "dup_sandbox_modes":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allowed_sandbox_modes = ["read-only"]\n'
            'allow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n'
        )
    elif behavior == "dup_feedback_header":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n'
            '[feedback]\n'
        )
    elif behavior == "dup_feedback_enabled":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\nenabled = true\n'
        )
    elif behavior == "dotted_feedback_key":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            'feedback.enabled = true\n'
            '[feedback]\nenabled = false\n'
        )
    elif behavior == "indented_table_header":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            '  [x]\nallow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n'
        )
    elif behavior == "indented_dup_hooks":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            '  allow_managed_hooks_only = false\n'
            '[feedback]\nenabled = false\n'
        )
    elif behavior == "multiline_danger_full_access":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = [\n'
            '  "read-only",\n'
            '  "danger-full-access",\n'
            ']\n'
            'allow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n'
        )
    elif behavior == "multiline_triple_dquote":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            'note = ' + '"""' + '\n[feedback]\nenabled = false\n' + '"""' + '\n'
        )
    elif behavior == "multiline_triple_squote":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            "note = '''\n[feedback]\nenabled = false\n'''\n"
        )

    elif behavior == "quoted_key_dquote":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            '"allow_managed_hooks_only" = false\n'
            '[feedback]\nenabled = false\n'
        )
    elif behavior == "quoted_key_squote":
        return (
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            "[feedback]\nenabled = false\n"
            "  'enabled' = true\n"
        )
    raise AssertionError(behavior)


def test_published_requirements_keep_the_kit_invariants() -> None:
    """Moved from clients/install.sh (which no longer writes machine-wide files): the standard tier's file passes the check."""
    assert cmf.requirements_problems(_requirements_case("valid")) == []


@pytest.mark.parametrize("behavior", ["empty", "whitespace", "missing_invariants", "missing_hooks_only", "missing_approval_policies", "danger_full_access", "hooks_only_false", "missing_feedback", "feedback_enabled_true", "hooks_under_table", "dup_hooks_only", "dup_sandbox_modes", "dup_feedback_header", "dup_feedback_enabled", "dotted_feedback_key", "indented_table_header", "indented_dup_hooks", "multiline_danger_full_access", "multiline_triple_dquote", "multiline_triple_squote", "quoted_key_dquote", "quoted_key_squote"])
def test_requirements_without_the_invariants_are_refused(behavior: str) -> None:
    problems = cmf.requirements_problems(_requirements_case(behavior), "policies/codex/dev/requirements.toml")
    assert len(problems) == 1 and problems[0].startswith("refusing")


def test_the_check_reads_the_environment_file_else_the_standard_tier(tmp_path: Path) -> None:
    """What an MDM tool would distribute: the environment's own requirements.toml, else policies/codex/standard/requirements.toml."""
    rendered = tmp_path / "rendered"
    (rendered / "policies" / "codex" / "dev").mkdir(parents=True)
    assert cmf.requirements_source(REPO, rendered, "dev") == STANDARD_TOML
    own = rendered / "policies" / "codex" / "dev" / "requirements.toml"
    own.write_text(_requirements_case("danger_full_access"), encoding="utf-8")
    assert cmf.requirements_source(REPO, rendered, "dev") == own
    assert [p for p in cmf.check(REPO, rendered, None) if "refusing Codex requirements.toml" in p]


def test_config_check_runs_the_codex_managed_files_check() -> None:
    text = CONFIG_CHECK_YML.read_text(encoding="utf-8")
    assert "python3 ops/cap_kit_ops/codex_managed_files.py --repo . --rendered \"$RENDERED\"" in text

def _mcp_step_script() -> str:
    text = CONFIG_CHECK_YML.read_text(encoding="utf-8")
    marker = "- name: MCP servers and skills agree with the allowlists and skills/"
    assert marker in text, f"{marker!r} not found in {CONFIG_CHECK_YML}"
    after = text.split(marker, 1)[1]
    run_block = after.split("run: |\n", 1)[1].split("\n      - name: ", 1)[0]
    return textwrap.dedent(run_block)


def test_config_check_checks_per_env_requirements_both_ways(tmp_path: Path) -> None:
    if not shutil.which("jq"):
        pytest.skip("jq is required to run config-check MCP step")

    step_script = _mcp_step_script()

    def _setup_case(
        case_dir: Path,
        *,
        cfg_servers: list[str],
        req_servers: list[str],
        std_servers: list[str],
    ) -> subprocess.CompletedProcess[str]:
        (case_dir / "config" / "dev").mkdir(parents=True)
        (case_dir / "config" / "dev" / "coding-agent-config.json").write_text(
            json.dumps({"mcp_servers": {"names": cfg_servers}, "skills": {"names": []}}),
            encoding="utf-8",
        )
        rendered = case_dir / "rendered"
        claude_dir = rendered / "policies" / "claude" / "dev" / "managed-settings.d"
        codex_dir = rendered / "policies" / "codex" / "dev"
        std_dir = case_dir / "policies" / "codex" / "standard"
        claude_dir.mkdir(parents=True)
        codex_dir.mkdir(parents=True)
        std_dir.mkdir(parents=True)

        dashed_cfg = [s.replace(".", "-") for s in cfg_servers]
        (claude_dir / "55-cap-mcp.json").write_text(
            json.dumps({"allowedMcpServers": [{"serverName": n} for n in dashed_cfg] + [{"serverName": "web_search"}]}),
            encoding="utf-8",
        )
        (codex_dir / "managed_config.toml").write_text(
            "\n".join(f"[mcp_servers.{n}]\ncommand = \"ug\"" for n in dashed_cfg) + "\n",
            encoding="utf-8",
        )
        (codex_dir / "requirements.toml").write_text(
            "\n".join(f"[mcp_servers.{n}.identity]\ncommand = \"ug\"" for n in req_servers) + "\n",
            encoding="utf-8",
        )
        (std_dir / "requirements.toml").write_text(
            "\n".join(f"[mcp_servers.{n}.identity]\ncommand = \"ug\"" for n in std_servers) + "\n",
            encoding="utf-8",
        )
        env = {
            "HOME": str(case_dir),
            "PATH": os.environ.get("PATH", "/usr/bin:/bin:/opt/homebrew/bin"),
            "RENDERED": str(rendered),
        }
        return subprocess.run(["bash", "-c", step_script], cwd=case_dir, env=env, capture_output=True, text=True, check=False, timeout=20)

    # Reverse direction (kills E15): stale server in per-env requirements.toml not in config must fail!
    res_stale = _setup_case(
        tmp_path / "stale",
        cfg_servers=["system.ai.genie_one_mcp"],
        req_servers=["system-ai-genie_one_mcp", "stale-extra-server"],
        std_servers=["system-ai-genie_one_mcp"],
    )
    assert res_stale.returncode != 0
    assert "stale-extra-server is allowed in requirements.toml but not in" in res_stale.stdout + res_stale.stderr

    # MDM drift warning-only: extra server in config/per-env vs static standard/requirements.toml warns but passes!
    res_warn = _setup_case(
        tmp_path / "warn",
        cfg_servers=["system.ai.genie_one_mcp", "cat.cap_gateway.my_sql"],
        req_servers=["system-ai-genie_one_mcp", "cat-cap_gateway-my_sql"],
        std_servers=["system-ai-genie_one_mcp"],
    )
    assert res_warn.returncode == 0, res_warn.stdout + res_warn.stderr
    assert "::warning" in res_warn.stdout
    assert "MDM machines will not get this server until the package is rebuilt from policies/codex/dev/requirements.toml" in res_warn.stdout
    assert "cat-cap_gateway-my_sql" in res_warn.stdout

    # Reverse MDM drift warning (kills E22): server removed from config/per-env but still in static standard/requirements.toml!
    res_removed = _setup_case(
        tmp_path / "removed",
        cfg_servers=[],
        req_servers=[],
        std_servers=["system-ai-genie_one_mcp"],
    )
    assert res_removed.returncode == 0, res_removed.stdout + res_removed.stderr
    assert "::warning" in res_removed.stdout
    assert "MDM machines still allow this removed server until the package is rebuilt from policies/codex/dev/requirements.toml" in res_removed.stdout
    assert "system-ai-genie_one_mcp" in res_removed.stdout


def test_clients_tf_excludes_codex_from_trial_published() -> None:
    text = CLIENTS_TF.read_text(encoding="utf-8")
    trial_block = text.split("trial_published = merge(")[1].split("change_manifest =")[0]
    assert "policies/claude/" in trial_block
    assert "policies/codex/" not in trial_block
