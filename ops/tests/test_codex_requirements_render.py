"""Tests for per-environment Codex requirements.toml rendering, invariants, and installer/CI parity."""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

try:
    import tomllib
except ModuleNotFoundError:  # Python 3.10
    import tomli as tomllib

REPO = Path(__file__).resolve().parents[2]
CLIENT_FILES_DIR = REPO / "infra" / "terraform" / "workspace" / "modules" / "client-files"
STANDARD_TOML = REPO / "policies" / "codex" / "standard" / "requirements.toml"
TEMPLATE_TFTPL = CLIENT_FILES_DIR / "templates" / "codex-requirements.toml.tftpl"
INSTALL_SH = REPO / "clients" / "install.sh"
CONFIG_CHECK_YML = REPO / ".github" / "workflows" / "config-check.yml"
CLIENTS_TF = REPO / "infra" / "terraform" / "workspace" / "clients.tf"
TERRAFORM = "/opt/homebrew/bin/terraform"


def _tf_eval(expr: str, *, config_file: str | None = None, kit_file: str | None = None) -> object:
    cmd = [
        TERRAFORM,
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
    )
    # terraform console prints a JSON-encoded string literal for jsonencode(...)
    raw = res.stdout.strip()
    return json.loads(json.loads(raw))


def _non_mcp(data: dict) -> dict:
    return {k: v for k, v in data.items() if k != "mcp_servers"}


def test_standard_and_template_invariants_match() -> None:
    """Sync-pair: non-MCP security invariants in standard/requirements.toml and codex-requirements.toml.tftpl must not drift."""
    standard_data = tomllib.loads(STANDARD_TOML.read_text(encoding="utf-8"))

    # Render the template with zero MCP servers by stripping the HCL for-loop block.
    tpl_text = TEMPLATE_TFTPL.read_text(encoding="utf-8")
    tpl_text = tpl_text.replace("${environment}", "standard")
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
        kit_file="tests/fixtures/kit-no-labels.yaml",
        config_file="tests/fixtures/config-two-mcp.json",
    )
    parsed_two = tomllib.loads(files_two["policies/codex/dev/requirements.toml"])
    assert parsed_two["mcp_servers"] == {
        "cat-cap_gateway-my_sql": {"identity": {"command": "ug"}},
        "system-ai-genie_one_mcp": {"identity": {"command": "ug"}},
    }

    files_none = _tf_eval(
        "local.files",
        kit_file="tests/fixtures/kit-no-labels.yaml",
        config_file="tests/fixtures/config-no-mcp.json",
    )
    parsed_none = tomllib.loads(files_none["policies/codex/dev/requirements.toml"])
    assert "mcp_servers" not in parsed_none
    standard = tomllib.loads(STANDARD_TOML.read_text(encoding="utf-8"))
    assert _non_mcp(parsed_none) == _non_mcp(standard)


def test_toml_key_injection_refused() -> None:
    problems = _tf_eval(
        "local.mcp_problems",
        kit_file="tests/fixtures/kit-no-labels.yaml",
        config_file="tests/fixtures/config-mcp-injection.json",
    )
    assert len(problems) == 1
    files = _tf_eval(
        "local.files",
        kit_file="tests/fixtures/kit-no-labels.yaml",
        config_file="tests/fixtures/config-mcp-injection.json",
    )
    assert "policies/codex/dev/requirements.toml" not in files


def test_install_sh_syntax_and_per_env_requirements() -> None:
    subprocess.run(["bash", "-n", str(INSTALL_SH)], check=True)
    text = INSTALL_SH.read_text(encoding="utf-8")
    assert "policies/codex/$ENV_NAME/requirements.toml" in text
    assert "policies/codex/standard/requirements.toml" in text


def test_config_check_checks_per_env_requirements_both_ways() -> None:
    text = CONFIG_CHECK_YML.read_text(encoding="utf-8")
    assert "$RENDERED/policies/codex/$env/requirements.toml" in text
    assert "policies/codex/standard/requirements.toml" not in text.split("MCP servers and skills agree")[1].split(
        "Model lists and defaults agree"
    )[0]


def test_clients_tf_excludes_codex_from_trial_published() -> None:
    text = CLIENTS_TF.read_text(encoding="utf-8")
    trial_block = text.split("trial_published = merge(")[1].split("change_manifest =")[0]
    assert "policies/claude/" in trial_block
    assert "policies/codex/" not in trial_block
