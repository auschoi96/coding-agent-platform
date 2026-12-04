"""Tests for per-environment Codex requirements.toml rendering, invariants, and installer/CI parity."""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import textwrap
from pathlib import Path

import pytest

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


def _tf_eval(expr: str, *, config_file: str | None = None, kit_file: str | None = None) -> object:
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


def _run_install_sh_with_fake_cli(
    tmp_path: Path,
    *,
    per_env_behavior: str,
    codex_config_present: bool = False,
    codex_ls_behavior: str | None = None,
    extra_args: list[str] | None = None,
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    """Run clients/install.sh against a fake databricks CLI in an isolated temp HOME."""
    node_bin = shutil.which("node")
    npm_bin = shutil.which("npm")
    if not node_bin or not npm_bin:
        if os.environ.get("CI"):
            pytest.fail("node and npm are required in CI to run clients/install.sh")
        pytest.skip("node and npm are required to run clients/install.sh")

    fake_home = tmp_path / "home"
    fake_home.mkdir(parents=True, exist_ok=True)
    fake_bin = tmp_path / "bin"
    fake_bin.mkdir(parents=True, exist_ok=True)
    # Symlink only node into fake_bin; stub npm/curl/uv/ug to fail fast so install.sh can never touch the network.
    (fake_bin / "node").symlink_to(node_bin)
    for stub_name in ("npm", "curl", "uv", "ug"):
        stub = fake_bin / stub_name
        stub.write_text("#!/usr/bin/env bash\nexit 1\n", encoding="utf-8")
        stub.chmod(0o755)
    calls_log = tmp_path / "db_calls.log"

    valid_req = STANDARD_TOML.read_text(encoding="utf-8")
    per_env_file = tmp_path / "per_env_req.toml"
    standard_file = tmp_path / "standard_req.toml"
    standard_file.write_text(valid_req, encoding="utf-8")

    if per_env_behavior == "valid":
        per_env_file.write_text(valid_req, encoding="utf-8")
    elif per_env_behavior == "empty":
        per_env_file.write_text("", encoding="utf-8")
    elif per_env_behavior == "whitespace":
        per_env_file.write_text("   \n\t\n", encoding="utf-8")
    elif per_env_behavior == "missing_invariants":
        per_env_file.write_text('allow_remote_control = false\n[feedback]\nenabled = false\n', encoding="utf-8")
    elif per_env_behavior == "missing_hooks_only":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            '[feedback]\nenabled = false\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "missing_approval_policies":
        per_env_file.write_text(
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "danger_full_access":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write", "danger-full-access"]\n'
            'allow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "hooks_only_false":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = false\n'
            '[feedback]\nenabled = false\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "missing_feedback":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "feedback_enabled_true":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            '[other]\nenabled = false\n'
            '[feedback]\nenabled = true\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "hooks_under_table":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            '[x]\nallow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "dup_hooks_only":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            'allow_managed_hooks_only = false\n'
            '[feedback]\nenabled = false\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "dup_sandbox_modes":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allowed_sandbox_modes = ["read-only"]\n'
            'allow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "dup_feedback_header":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n'
            '[feedback]\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "dup_feedback_enabled":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\nenabled = true\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "dotted_feedback_key":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            'feedback.enabled = true\n'
            '[feedback]\nenabled = false\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "indented_table_header":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            '  [x]\nallow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "indented_dup_hooks":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            '  allow_managed_hooks_only = false\n'
            '[feedback]\nenabled = false\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "multiline_danger_full_access":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = [\n'
            '  "read-only",\n'
            '  "danger-full-access",\n'
            ']\n'
            'allow_managed_hooks_only = true\n'
            '[feedback]\nenabled = false\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "multiline_triple_dquote":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            'note = ' + '"""' + '\n[feedback]\nenabled = false\n' + '"""' + '\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "multiline_triple_squote":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            "note = '''\n[feedback]\nenabled = false\n'''\n",
            encoding="utf-8",
        )

    elif per_env_behavior == "quoted_key_dquote":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            '"allow_managed_hooks_only" = false\n'
            '[feedback]\nenabled = false\n',
            encoding="utf-8",
        )
    elif per_env_behavior == "quoted_key_squote":
        per_env_file.write_text(
            'allowed_approval_policies = ["untrusted", "on-request"]\n'
            'allowed_sandbox_modes = ["read-only", "workspace-write"]\n'
            'allow_managed_hooks_only = true\n'
            "[feedback]\nenabled = false\n"
            "  'enabled' = true\n",
            encoding="utf-8",
        )

    # Determine what `fs ls .../policies/codex/dev` reports for this scenario.
    # Presence of config.toml and requirements.toml is decided strictly by listing, never CLI error text.
    effective_ls = codex_ls_behavior or (
        per_env_behavior
        if per_env_behavior in ("permission_denied", "dns_no_such_host", "user_does_not_exist", "request_id_with_404")
        else "ok"
    )
    codex_ls_entries = ["managed_config.toml", "model-catalog.json"]
    if codex_config_present:
        codex_ls_entries.append("config.toml")
    if per_env_behavior not in ("does_not_exist", "not_found_404", "cli_v126_missing"):
        codex_ls_entries.append("requirements.toml")
    codex_ls_output = "\\n".join(codex_ls_entries)

    fake_db = fake_bin / "databricks"
    fake_db.write_text(
        f"""#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "{calls_log}"
if [ "$1" = "auth" ] && [ "$2" = "describe" ]; then
  echo '{{"details":{{"host":"https://example.cloud.databricks.com"}}}}'
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "get" ]; then
  echo '{{"coding_agent_configs":[{{"update_time":"2026-12-01T00:00:00Z"}}]}}'
  exit 0
fi
if [ "$1" = "fs" ] && [ "$2" = "ls" ]; then
  case "$3" in
    */policies/codex/dev)
      case "{effective_ls}" in
        ok)
          printf '{codex_ls_output}\\n'
          exit 0
          ;;
        permission_denied)
          echo "Error: 403 PERMISSION_DENIED" >&2
          exit 1
          ;;
        dns_no_such_host)
          echo "Error: dial tcp: lookup example.cloud.databricks.com: no such host" >&2
          exit 1
          ;;
        user_does_not_exist)
          echo "Error: User does not exist or is not authorized" >&2
          exit 1
          ;;
        request_id_with_404)
          echo "Error: PERMISSION_DENIED: request id 7a404b1c" >&2
          exit 1
          ;;
      esac
      ;;
    *)
      echo "Error: file does not exist: $3" >&2
      exit 1
      ;;
  esac
fi
if [ "$1" = "fs" ] && [ "$2" = "cat" ]; then
  src="$3"
  case "$src" in
    */clients/install.sh)
      exit 1
      ;;
    */config/dev/client.json)
      echo '{{"ug":{{"commit":"{"0"*40}"}},"claude_code":"1.0.0","codex":"0.166.0","databricks_cli":"0.200.0"}}'
      exit 0
      ;;
    */policies/codex/dev/managed_config.toml)
      echo 'model_provider = "databricks"'
      exit 0
      ;;
    */policies/codex/dev/model-catalog.json)
      echo '{{"models":[]}}'
      exit 0
      ;;
    */policies/codex/dev/config.toml)
      if [ "{"1" if codex_config_present else "0"}" = "1" ]; then
        echo 'model_reasoning_effort = "high"'
        exit 0
      fi
      # Databricks CLI v1.26.0 exact missing-file error text (proves install.sh never calls fs cat when absent from ls)
      echo "Error: file does not exist: /Volumes/cat/cap_gateway/clients/policies/codex/dev/config.toml" >&2
      exit 1
      ;;
    */policies/codex/dev/requirements.toml)
      case "{per_env_behavior}" in
        valid|empty|whitespace|missing_invariants|missing_hooks_only|missing_approval_policies|danger_full_access|hooks_only_false|missing_feedback|feedback_enabled_true|hooks_under_table|dup_hooks_only|dup_sandbox_modes|dup_feedback_header|dup_feedback_enabled|dotted_feedback_key|indented_table_header|indented_dup_hooks|multiline_danger_full_access|multiline_triple_dquote|multiline_triple_squote|quoted_key_dquote|quoted_key_squote)
          cat "{per_env_file}"
          exit 0
          ;;
        *)
          # Databricks CLI v1.26.0 exact missing-file error text
          echo "Error: file does not exist: /Volumes/cat/cap_gateway/clients/policies/codex/dev/requirements.toml" >&2
          exit 1
          ;;
      esac
      ;;
    */policies/codex/standard/requirements.toml)
      cat "{standard_file}"
      exit 0
      ;;
  esac
fi
exit 1
""",
        encoding="utf-8",
    )
    fake_db.chmod(fake_db.stat().st_mode | stat.S_IXUSR)
    for stub_name, exit_code in (("curl", 1), ("osascript", 0)):
        stub = fake_bin / stub_name
        stub.write_text(f"#!/usr/bin/env bash\nexit {exit_code}\n", encoding="utf-8")
        stub.chmod(stub.stat().st_mode | stat.S_IXUSR)

    env = {
        "HOME": str(fake_home),
        "PATH": f"{fake_bin}:{os.environ.get('PATH', '/usr/bin:/bin:/opt/homebrew/bin')}",
    }
    args = ["bash", str(INSTALL_SH), "--env", "dev", "--volume", "/Volumes/cat/cap_gateway/clients", "--no-schedule"]
    if extra_args:
        args.extend(extra_args)
    res = subprocess.run(
        args,
        env=env,
        stdin=subprocess.DEVNULL,
        start_new_session=True,
        capture_output=True,
        text=True,
        check=False,
        timeout=20,
    )
    calls = calls_log.read_text(encoding="utf-8").splitlines() if calls_log.exists() else []
    return res, calls


def test_install_sh_syntax_and_per_env_requirements() -> None:
    subprocess.run(["bash", "-n", str(INSTALL_SH)], check=True, timeout=20)
    text = INSTALL_SH.read_text(encoding="utf-8")
    assert "policies/codex/$ENV_NAME/requirements.toml" in text
    assert "policies/codex/standard/requirements.toml" in text


def test_install_sh_valid_per_env_requirements(tmp_path: Path) -> None:
    res, calls = _run_install_sh_with_fake_cli(tmp_path, per_env_behavior="valid")
    out = res.stdout + res.stderr
    assert "refusing" not in out
    assert "can't read" not in out
    assert any("policies/codex/dev/requirements.toml" in c for c in calls)
    assert not any("policies/codex/standard/requirements.toml" in c for c in calls)


def test_install_sh_missing_per_env_falls_back_to_standard(tmp_path: Path) -> None:
    res, calls = _run_install_sh_with_fake_cli(tmp_path, per_env_behavior="does_not_exist")
    out = res.stdout + res.stderr
    assert "refusing" not in out
    assert "can't read" not in out
    assert any("fs ls" in c and "policies/codex/dev" in c for c in calls)
    # Never attempts fs cat on missing per-env requirements.toml (presence decided by fs ls)
    assert not any("fs cat" in c and "policies/codex/dev/requirements.toml" in c for c in calls)
    assert any("fs cat" in c and "policies/codex/standard/requirements.toml" in c for c in calls)


def test_install_sh_codex_config_fetch_uses_fs_ls_not_cli_error_text(tmp_path: Path) -> None:
    # (a) Listing lacks config.toml -> skipped, install & --update continue cleanly, direct fs cat never called
    res_absent, calls_absent = _run_install_sh_with_fake_cli(
        tmp_path / "absent", per_env_behavior="valid", codex_config_present=False
    )
    out_absent = res_absent.stdout + res_absent.stderr
    assert "can't read" not in out_absent
    assert any("fs ls" in c and "policies/codex/dev" in c for c in calls_absent)
    assert not any("fs cat" in c and "policies/codex/dev/config.toml" in c for c in calls_absent)

    res_absent_upd, calls_absent_upd = _run_install_sh_with_fake_cli(
        tmp_path / "absent-upd", per_env_behavior="valid", codex_config_present=False, extra_args=["--update"]
    )
    out_absent_upd = res_absent_upd.stdout + res_absent_upd.stderr
    assert "Sign in again" not in out_absent_upd
    assert "Can't read" not in out_absent_upd
    assert not any("fs cat" in c and "policies/codex/dev/config.toml" in c for c in calls_absent_upd)

    # (b) Listing has config.toml -> fetched
    res_present, calls_present = _run_install_sh_with_fake_cli(
        tmp_path / "present", per_env_behavior="valid", codex_config_present=True
    )
    out_present = res_present.stdout + res_present.stderr
    assert "can't read" not in out_present
    assert any("fs cat" in c and "policies/codex/dev/config.toml" in c for c in calls_present)

    # (c) Listing fails -> normal error path (install dies, --update exits 0 without fallback)
    res_ls_fail, calls_ls_fail = _run_install_sh_with_fake_cli(
        tmp_path / "ls-fail", per_env_behavior="valid", codex_ls_behavior="permission_denied"
    )
    assert res_ls_fail.returncode != 0
    assert "can't read" in (res_ls_fail.stdout + res_ls_fail.stderr)
    assert not any("policies/codex/dev/config.toml" in c for c in calls_ls_fail)
    assert not any("policies/codex/standard/requirements.toml" in c for c in calls_ls_fail)

    res_ls_fail_upd, calls_ls_fail_upd = _run_install_sh_with_fake_cli(
        tmp_path / "ls-fail-upd",
        per_env_behavior="valid",
        codex_ls_behavior="permission_denied",
        extra_args=["--update"],
    )
    assert res_ls_fail_upd.returncode == 0
    assert not any("policies/codex/standard/requirements.toml" in c for c in calls_ls_fail_upd)

    # (d) Stub emitting CLI v1.26's exact "Error: file does not exist: <path>" on direct fs cat proves nothing parses error text
    res_v126, calls_v126 = _run_install_sh_with_fake_cli(
        tmp_path / "v126", per_env_behavior="cli_v126_missing", codex_config_present=False, extra_args=["--update"]
    )
    out_v126 = res_v126.stdout + res_v126.stderr
    assert "Sign in again" not in out_v126
    assert "Can't read" not in out_v126
    assert not any("fs cat" in c and "policies/codex/dev/config.toml" in c for c in calls_v126)
    assert not any("fs cat" in c and "policies/codex/dev/requirements.toml" in c for c in calls_v126)
    assert any("fs cat" in c and "policies/codex/standard/requirements.toml" in c for c in calls_v126)


def test_install_sh_404_not_found_falls_back_cleanly(tmp_path: Path) -> None:
    res, calls = _run_install_sh_with_fake_cli(tmp_path, per_env_behavior="not_found_404")
    out = res.stdout + res.stderr
    assert "refusing" not in out
    assert "can't read" not in out
    assert any("policies/codex/standard/requirements.toml" in c for c in calls)

    # In --update mode, 404 must fall back cleanly without printing "Sign in again".
    res_upd, calls_upd = _run_install_sh_with_fake_cli(
        tmp_path / "upd",
        per_env_behavior="not_found_404",
        extra_args=["--update"],
    )
    upd_out = res_upd.stdout + res_upd.stderr
    assert "Sign in again" not in upd_out
    assert "Can't read" not in upd_out
    assert any("policies/codex/standard/requirements.toml" in c for c in calls_upd)


@pytest.mark.parametrize("behavior", ["empty", "whitespace", "missing_invariants", "missing_hooks_only", "missing_approval_policies", "danger_full_access", "hooks_only_false", "missing_feedback", "feedback_enabled_true", "hooks_under_table", "dup_hooks_only", "dup_sandbox_modes", "dup_feedback_header", "dup_feedback_enabled", "dotted_feedback_key", "indented_table_header", "indented_dup_hooks", "multiline_danger_full_access", "multiline_triple_dquote", "multiline_triple_squote", "quoted_key_dquote", "quoted_key_squote"])
def test_install_sh_refuses_empty_or_corrupt_per_env_without_fallback(tmp_path: Path, behavior: str) -> None:
    res, calls = _run_install_sh_with_fake_cli(tmp_path, per_env_behavior=behavior)
    out = res.stdout + res.stderr
    assert res.returncode != 0
    assert "refusing" in out
    assert not any("policies/codex/standard/requirements.toml" in c for c in calls)


@pytest.mark.parametrize(
    "behavior",
    ["permission_denied", "dns_no_such_host", "user_does_not_exist", "request_id_with_404"],
)
def test_install_sh_non_missing_errors_never_fall_back_to_standard(tmp_path: Path, behavior: str) -> None:
    # Transient DNS, auth, or hex request-id errors containing '404' must never fall back to static standard/requirements.toml
    # (which could re-allow an MCP server that was killed in the per-environment requirements.toml).
    res, calls = _run_install_sh_with_fake_cli(tmp_path / "install", per_env_behavior=behavior)
    out = res.stdout + res.stderr
    assert res.returncode != 0
    assert "can't read" in out
    assert not any("policies/codex/standard/requirements.toml" in c for c in calls)

    res_upd, calls_upd = _run_install_sh_with_fake_cli(
        tmp_path / "update",
        per_env_behavior=behavior,
        extra_args=["--update"],
    )
    assert res_upd.returncode == 0
    assert not any("policies/codex/standard/requirements.toml" in c for c in calls_upd)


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
