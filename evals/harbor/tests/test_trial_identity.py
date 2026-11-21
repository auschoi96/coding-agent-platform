"""Trials as cap-trial (M16 PR-G2b): the trial drop-ins derived from the developer drop-ins, the Sandbox token command and the managed MCP
config's headersHelper (run in a real shell against a stand-in credential file), the MCP list the provider gets, the scrub of every
credential, the MCP servers recorded per trial, and harbor_job's refusals before it touches the workspace."""

import json
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

import harbor_job
import pytest
from cap_harbor.databricks_sandbox import SANDBOX_TOKEN_COMMAND, managed_mcp
from cap_harbor.results import mcp_servers
from conftest import REPO

# Dev's developer drop-ins as rendered (infra/terraform/workspace/modules/client-files); a sample input for the trial settings.
DEV = Path(__file__).parent / "fixtures" / "developer-drop-ins"
CFG = "/run/lakebox/databrickscfg"


def run_shell(shell: str, command: str, cfg) -> str:
    """Run a command as Claude Code would (through a shell), with the credential file path pointed at a stand-in."""
    return subprocess.run([shell, "-c", command.replace(CFG, str(cfg))], capture_output=True, text=True, check=True).stdout


@pytest.fixture
def cfg(tmp_path):
    f = tmp_path / "databrickscfg"
    f.write_text("[DEFAULT]\nauth_type = pat\nhost = https://example.cloud.databricks.com\ntoken = eyJhbGciOi.eyJzdWIi.c2ln\n")
    return f


def test_trial_settings_keep_the_developer_settings_and_swap_the_key():
    developer = json.loads((DEV / "50-cap-gateway.json").read_text())
    trial = harbor_job.trial_settings(developer, SANDBOX_TOKEN_COMMAND)
    assert trial["apiKeyHelper"] == SANDBOX_TOKEN_COMMAND
    # The Job picks the model, so the developers' default doesn't come along: as a managed setting it would outrank Harbor's choice.
    assert "model" in developer and "model" not in trial
    # Everything else as developers have it: the model allowlist, its enforcement, the picker.
    for key in ("availableModels", "enforceAvailableModels", "modelPicker"):
        assert trial[key] == developer[key]
    assert {k: v for k, v in trial["env"].items() if k != "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"} == developer["env"]
    assert trial["env"]["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] == "1"
    assert "ug " not in json.dumps(trial)


def test_trial_settings_leave_a_drop_in_without_a_key_helper_alone_but_for_the_traffic_switch():
    developer = json.loads((DEV / "55-cap-mcp.json").read_text())
    trial = harbor_job.trial_settings(developer, SANDBOX_TOKEN_COMMAND)
    assert "apiKeyHelper" not in trial
    assert {k: v for k, v in trial.items() if k != "env"} == developer


def test_write_trial_settings_covers_every_developer_drop_in(tmp_path):
    out = harbor_job.write_trial_settings(DEV, tmp_path / "trial-settings", SANDBOX_TOKEN_COMMAND)
    assert sorted(f.name for f in out.glob("*.json")) == sorted(f.name for f in DEV.glob("*.json"))
    assert json.loads((out / "50-cap-gateway.json").read_text())["apiKeyHelper"] == SANDBOX_TOKEN_COMMAND


def test_write_trial_settings_allows_the_trials_mcp_servers(tmp_path):
    # The developer allowlist names the published servers only; a component suite's candidate server must not be filtered out.
    out = harbor_job.write_trial_settings(DEV, tmp_path / "t", SANDBOX_TOKEN_COMMAND, ("system-ai-dbsql", "system-ai-genie_one_mcp"))
    assert json.loads((out / "57-trial-mcp.json").read_text()) == {
        "allowedMcpServers": [{"serverName": "system-ai-dbsql"}, {"serverName": "system-ai-genie_one_mcp"}]}
    assert not (harbor_job.write_trial_settings(DEV, tmp_path / "u", SANDBOX_TOKEN_COMMAND) / "57-trial-mcp.json").exists()


def test_write_trial_settings_pins_the_runs_model_over_the_platforms(tmp_path):
    # The platform's managed file on default-image Sandboxes sets env ANTHROPIC_MODEL to the published default; a later drop-in wins.
    out = harbor_job.write_trial_settings(DEV, tmp_path / "t", SANDBOX_TOKEN_COMMAND, model="c.cap_gateway.coding_fast")
    assert json.loads((out / "58-trial-model.json").read_text()) == {"env": {"ANTHROPIC_MODEL": "c.cap_gateway.coding_fast"}}
    assert sorted(f.name for f in out.glob("*.json"))[-1] == "58-trial-model.json"  # after every developer drop-in
    assert not (harbor_job.write_trial_settings(DEV, tmp_path / "u", SANDBOX_TOKEN_COMMAND) / "58-trial-model.json").exists()


def test_write_trial_settings_refuses_a_folder_that_is_not_the_developer_drop_ins(tmp_path):
    with pytest.raises(ValueError, match="no drop-in with an apiKeyHelper"):
        harbor_job.write_trial_settings(REPO / "policies" / "claude" / "standard" / "managed-settings.d", tmp_path / "out", SANDBOX_TOKEN_COMMAND)


def test_copy_settings_snapshots_the_tier_once(tmp_path):
    tier = REPO / "policies" / "claude" / "standard" / "managed-settings.d"
    out = harbor_job.copy_settings(tier, tmp_path / "policy-tier")
    assert sorted(f.name for f in out.iterdir()) == sorted(f.name for f in tier.glob("*.json"))
    assert all((out / f.name).read_bytes() == f.read_bytes() for f in tier.glob("*.json"))


@pytest.mark.parametrize("make", [lambda d: None, lambda d: d.mkdir(), lambda d: (d.mkdir(), (d / "README.md").write_text("x"))])
def test_copy_settings_refuses_a_missing_or_empty_folder(tmp_path, make):
    make(tmp_path / "tier")
    with pytest.raises(ValueError, match="has no drop-ins"):
        harbor_job.copy_settings(tmp_path / "tier", tmp_path / "out")


@pytest.mark.parametrize("shell", ["sh", "bash"])
def test_the_token_command_prints_the_sandbox_token(shell, cfg):
    assert run_shell(shell, SANDBOX_TOKEN_COMMAND, cfg).strip() == "eyJhbGciOi.eyJzdWIi.c2ln"


@pytest.mark.parametrize("shell", ["sh", "bash"])
def test_the_headers_helper_prints_a_bearer_header_as_json(shell, cfg):
    config = managed_mcp([{"name": "system-ai-dbsql", "url": "https://example.cloud.databricks.com/ai-gateway/mcp-services/system.ai.dbsql"}])
    entry = config["mcpServers"]["system-ai-dbsql"]
    assert entry["type"] == "http" and entry["url"].endswith("/system.ai.dbsql") and "headers" not in entry
    assert json.loads(run_shell(shell, entry["headersHelper"], cfg)) == {"Authorization": "Bearer eyJhbGciOi.eyJzdWIi.c2ln"}


def test_trial_mcp_uses_ugs_names_and_carries_no_credential():
    servers = harbor_job.trial_mcp("https://h", ["system.ai.genie_one_mcp", "main.tools.sql"])
    assert servers == [{"name": "system-ai-genie_one_mcp", "url": "https://h/ai-gateway/mcp-services/system.ai.genie_one_mcp"},
                       {"name": "main-tools-sql", "url": "https://h/ai-gateway/mcp-services/main.tools.sql"}]


def test_scrub_removes_every_credential(tmp_path):
    (tmp_path / "a.json").write_text('{"x": "tok-eval", "y": "secret-trial"}')
    (tmp_path / "b.txt").write_text("nothing here")
    assert harbor_job.scrub(tmp_path, "tok-eval", "secret-trial", "") == 1
    assert (tmp_path / "a.json").read_text() == '{"x": "<redacted>", "y": "<redacted>"}'


def test_mcp_servers_recorded_from_the_providers_kwarg():
    agent = SimpleNamespace(mcp_servers=[], kwargs={})
    environment = SimpleNamespace(kwargs={"mcp_servers": [{"name": "system-ai-dbsql", "url": "https://h/ai-gateway/mcp-services/system.ai.dbsql"}]})
    assert mcp_servers(agent, environment) == ["system-ai-dbsql=https://h/ai-gateway/mcp-services/system.ai.dbsql"]
    assert mcp_servers(agent) == []


BASE = ["harbor_job.py", "--model", "anthropic/c.cap_gateway.coding_default", "--code-dir", ".", "--volume", "/tmp/v",
        "--trial-secret", "c.s.cap_trial_oauth", "--trial-client-id", "app"]


@pytest.mark.parametrize("extra", [["--agent", "codex"], ["--agent", "claude-code"]])
def test_harbor_job_refuses_before_touching_the_workspace(monkeypatch, extra):
    # Codex is paused (its route would carry cap-eval's credential into the Sandbox); Claude Code needs the developer drop-ins.
    monkeypatch.setattr(sys, "argv", BASE + extra)
    monkeypatch.setattr(harbor_job, "WorkspaceClient", lambda *a, **k: pytest.fail("reached the workspace"))
    with pytest.raises(SystemExit) as e:
        harbor_job.main()
    assert e.value.code == 2



def test_no_kit_drop_in_sets_the_model_variables_58_pins():
    # A later-numbered kit file setting either would win over 58-trial-model.json (env merges per key, later files win).
    for f in sorted((REPO / "policies" / "claude").rglob("*.json")):
        env = json.loads(f.read_text()).get("env") or {}
        assert not {"ANTHROPIC_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"} & set(env), f
    # The environments' own drop-ins are rendered from templates: none may name either variable.
    for f in sorted((REPO / "infra" / "terraform" / "workspace" / "modules" / "client-files" / "templates").glob("*.json.tftpl")):
        assert "ANTHROPIC_MODEL\"" not in f.read_text() and "CLAUDE_CODE_SUBAGENT_MODEL" not in f.read_text(), f
