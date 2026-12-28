"""Unit tests for restored Codex trials: CapCodexAgent, /etc/codex installation, trial TOML/requirements rendering,
harbor_job wiring (standard tier vs no-policy-tier), zero static credentials, and Codex model mismatch detection."""

from __future__ import annotations

import asyncio
import inspect
import json
import shlex
import subprocess
import sys
import tomllib
from pathlib import Path
from types import SimpleNamespace

import pytest
from harbor.agents.factory import AgentFactory
from harbor.agents.installed.codex import Codex
from harbor.environments.base import ExecResult, SandboxBuildFailedError
from harbor.models.agent.context import AgentContext
from harbor.models.trial.config import AgentConfig

import harbor_job
from cap_harbor import arms as arms_
from cap_harbor import reader_sql
from cap_harbor.reader_policy import ReaderError
from cap_harbor.codex_agent import CAP_CODEX_BIN, CAP_CODEX_DIR, CapCodexAgent
from cap_harbor.databricks_sandbox import (
    SANDBOX_TOKEN_COMMAND,
    DatabricksSandboxEnvironment,
    DatabricksSandboxOptions,
)
from cap_harbor.results import codex_model, digest, init_model, model_mismatches
from conftest import REPO

HARBOR_PINNED_COMMIT = "3cb627394b95d3ae605f31e0d694edf508cf4b7b"
CFG = "/run/lakebox/databrickscfg"


class _FakeEnv:
    """Records exec and upload calls made by CapCodexAgent without touching Databricks."""

    def __init__(self, *, installed_version: str | None = None) -> None:
        self.installed_version = installed_version
        self.exec_calls: list[dict] = []
        self.uploads: list[tuple[Path, str]] = []
        self.default_user = None

    async def exec(self, command: str, cwd=None, env=None, timeout_sec=None, user=None) -> ExecResult:
        self.exec_calls.append({"command": command, "cwd": cwd, "env": dict(env or {}), "user": user})
        if command.strip() == f"{CAP_CODEX_BIN} --version":
            if self.installed_version is not None:
                return ExecResult(stdout=f"codex-cli {self.installed_version}\n", stderr="", return_code=0)
            return ExecResult(stdout="", stderr="not found", return_code=127)
        if "CODEX_RUNTIME_ID" in command:
            return ExecResult(stdout="\nCODEX_RUNTIME_ID 0 0\n", stderr="", return_code=0)
        return ExecResult(stdout="", stderr="", return_code=0)

    async def upload_file(self, source_path: Path, target_path: str) -> None:
        self.uploads.append((Path(source_path), target_path))


# ---- Harbor base pin & factory resolution -----------------------------------


def test_harbor_codex_base_pin_and_factory_resolution(tmp_path, monkeypatch):
    """Pin the Harbor v0.26.0 Codex methods CapCodexAgent relies on and verify AgentFactory preflight + resolution."""
    jobs_yml = (REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8")
    assert HARBOR_PINNED_COMMIT in jobs_yml
    for method in ("name", "install", "run", "get_version_command", "build_cli_flags", "_build_register_skills_command"):
        assert hasattr(Codex, method), f"Harbor Codex missing expected method {method}"
    assert list(inspect.signature(Codex.run).parameters) == ["self", "instruction", "environment", "context"]

    # Preflight must succeed with ZERO API keys in the host env for standard, bypass_sandbox, and custom sandbox options.
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("CODEX_API_KEY", raising=False)
    for kwargs in (
        {"version": "0.166.0", "reasoning_effort": "medium"},
        {"version": "0.166.0", "bypass_sandbox": "true"},
        {"version": "0.166.0", "sandbox_mode": "read-only", "approval_policy": "on-request"},
    ):
        cfg = AgentConfig(
            name=harbor_job.CAP_CODEX_AGENT_PATH,
            model_name="openai/cat.cap_gateway.coding_codex",
            kwargs=kwargs,
        )
        AgentFactory.run_preflight(cfg)
        agent = AgentFactory.create_agent_from_config(cfg, logs_dir=tmp_path)
        assert isinstance(agent, CapCodexAgent)
        assert agent.name() == "codex"
        assert agent.get_version_command() == f"{CAP_CODEX_BIN} --version"

    # Non-openai provider prefix also passes preflight without any host API key.
    AgentFactory.run_preflight(
        AgentConfig(
            name=harbor_job.CAP_CODEX_AGENT_PATH,
            model_name="databricks/cat.cap_gateway.coding_codex",
            kwargs={"version": "0.166.0"},
        )
    )

    # Unknown kwargs still fail preflight cleanly.
    with pytest.raises(ValueError, match="Unknown option"):
        AgentFactory.run_preflight(
            AgentConfig(
                name=harbor_job.CAP_CODEX_AGENT_PATH,
                model_name="openai/cat.cap_gateway.coding_codex",
                kwargs={"not_a_real_option": "x"},
            )
        )


# ---- CapCodexAgent ----------------------------------------------------------


@pytest.mark.parametrize(
    ("kwargs", "match"),
    [
        ({"sandbox_mode": "invalid"}, "sandbox_mode"),
        ({"approval_policy": "always"}, "approval_policy"),
        ({"bypass_sandbox": "maybe"}, "bypass_sandbox"),
    ],
)
def test_cap_codex_agent_rejects_invalid_options(tmp_path, kwargs, match):
    with pytest.raises(ValueError, match=match):
        CapCodexAgent(logs_dir=tmp_path, model_name="openai/cat.cap_gateway.coding_codex", **kwargs)
    with pytest.raises(ValueError, match=match):
        AgentFactory.run_preflight(
            AgentConfig(
                name=harbor_job.CAP_CODEX_AGENT_PATH,
                model_name="openai/cat.cap_gateway.coding_codex",
                kwargs=kwargs,
            )
        )


def test_cap_codex_agent_install_skips_when_version_matches(tmp_path):
    env = _FakeEnv(installed_version="0.166.0")
    agent = CapCodexAgent(logs_dir=tmp_path, model_name="openai/cat.cap_gateway.coding_codex", version="0.166.0")
    asyncio.run(agent.install(env))
    assert len(env.exec_calls) == 1
    assert env.exec_calls[0]["command"] == f"{CAP_CODEX_BIN} --version"
    assert "/usr/local/bin/codex" not in env.exec_calls[0]["command"]


def test_cap_codex_agent_installs_pinned_version_into_isolated_dir(tmp_path, monkeypatch):
    env = _FakeEnv(installed_version=None)
    agent = CapCodexAgent(logs_dir=tmp_path, model_name="openai/cat.cap_gateway.coding_codex", version="0.166.0")

    async def fake_deps(*_a, **_k):
        return None

    monkeypatch.setattr(agent, "ensure_system_dependencies", fake_deps)
    asyncio.run(agent.install(env))
    install_cmd = env.exec_calls[-1]["command"]
    assert f"--prefix {CAP_CODEX_DIR}" in install_cmd
    assert "@openai/codex@0.166.0" in install_cmd
    assert f"{CAP_CODEX_BIN} --version" in install_cmd
    assert "NVM_DIR=/opt/cap-nvm" in install_cmd
    assert "set +eu;" in install_cmd
    assert "nvm install 22 && nvm alias default 22 || exit 1;" in install_cmd
    assert "/usr/local/bin/node" in install_cmd
    assert "/usr/local/bin/codex" not in install_cmd
    assert env.exec_calls[-1]["user"] == "root"


def test_cap_codex_agent_run_standard_tier_uses_workspace_write_and_zero_static_secrets(tmp_path, monkeypatch):
    env = _FakeEnv(installed_version="0.166.0")
    prompt_tpl = tmp_path / "prompt.txt"
    prompt_tpl.write_text("PREFIX: {{ instruction }}\n")
    agent = CapCodexAgent(
        logs_dir=tmp_path,
        model_name="openai/cat.cap_gateway.coding_codex",
        version="0.166.0",
        reasoning_effort="high",
        prompt_template_path=str(prompt_tpl),
    )
    # Must never consult model_connection (which looks up OPENAI_API_KEY in Harbor's process env).
    monkeypatch.setattr(
        CapCodexAgent,
        "model_connection",
        property(lambda self: pytest.fail("CapCodexAgent must not access model_connection")),
    )
    asyncio.run(agent.run("fix the bug", env, AgentContext()))

    run_call = next(c for c in env.exec_calls if f"{CAP_CODEX_BIN} exec" in c["command"])
    cmd = run_call["command"]
    assert "--sandbox workspace-write" in cmd
    assert '-c \'approval_policy="never"\'' in cmd
    assert "--dangerously-bypass-approvals-and-sandbox" not in cmd
    assert "env -u OPENAI_API_KEY -u CODEX_API_KEY -u DATABRICKS_BEARER" in cmd
    assert "--model cat.cap_gateway.coding_codex" in cmd
    assert "model_reasoning_effort=high" in cmd
    assert "PREFIX: fix the bug" in cmd
    assert "auth.json" not in "\n".join(c["command"] for c in env.exec_calls)
    for call in env.exec_calls:
        for key in ("OPENAI_API_KEY", "CODEX_API_KEY", "DATABRICKS_BEARER", "OPENAI_BASE_URL"):
            assert key not in call["env"]


def test_restricted_cli_policy_is_in_the_snapshot_and_only_allows_the_workspace(tmp_path):
    host = "https://test.workspace.example"
    settings = tmp_path / "codex-settings"
    settings.mkdir()
    managed = settings / "managed_config.toml"
    managed.write_text(harbor_job.codex_managed_config(host, SANDBOX_TOKEN_COMMAND, []))
    tier = harbor_job.write_codex_policy_tier(REPO / "policies/codex/standard", tmp_path / "codex-policy-tier", [])
    requirements = tier / "requirements.toml"
    previous = requirements.read_bytes()
    plan = SimpleNamespace(local_out=tmp_path, settings_dirs=[str(settings), str(tier)])
    before = digest([settings, tier])
    reader_sql.bind_policy(plan, host)
    assert plan.verify_codex_sql and digest([settings, tier]) != before
    assert requirements.read_bytes().startswith(previous)
    assert tomllib.loads(requirements.read_text())["network_proxy"] == {
        "enabled": True, "managed_allowed_domains_only": True, "allow_local_binding": True,
        "allow_upstream_proxy": False, "domains": {"test.workspace.example": "allow"},
    }
    assert tomllib.loads(managed.read_text())["shell_environment_policy"] == {
        "set": {"DATABRICKS_CONFIG_FILE": "/run/lakebox/databrickscfg"}}
    with pytest.raises(ReaderError):
        reader_sql.bind_policy(plan, host)
    for other in ["http://test.workspace.example", "https://admin@workspace.example", "https://test.workspace.example/path",
                  "https://*.workspace.example", "https://127.0.0.1", "https://test.localhost", "https://other.example"]:
        with pytest.raises(ReaderError):
            reader_sql.verify_policy(other, managed, requirements)
    with requirements.open("a") as stream:
        stream.write('"*.example" = "allow"\n')
    with pytest.raises(ReaderError):
        reader_sql.verify_policy(host, managed, requirements)


@pytest.mark.parametrize("outcome", ["verified", "timeout", "extra", "unavailable", "wrong_arm"])
def test_codex_verifies_bound_sql_before_inference_and_restores_user(tmp_path, outcome):
    trial = tmp_path / "trial"
    trial.mkdir()
    receipt = trial / "runtime-evidence.json"
    receipt.write_text(json.dumps({"trial": trial.name, "arm": "wrong" if outcome == "wrong_arm" else "current",
                                   "tools_list_verified": True}))
    env = object.__new__(DatabricksSandboxEnvironment)
    env._restricted = True
    env._studio_source = '{"catalog":"original","warehouse":"0123456789abcdef"}'
    env._codex_managed_config = tmp_path / "settings"
    env._trial_arm = "current"
    env._client = SimpleNamespace(config=SimpleNamespace(host="https://workspace.example", client_id="reader-example"))
    env.trial_paths = SimpleNamespace(trial_dir=trial)
    env.default_user = None
    calls = []
    async def execute(command, **opts):
        assert env.default_user == "sandbox-agent"
        if "CODEX_RUNTIME_ID" in command:
            return ExecResult(stdout="CODEX_RUNTIME_ID 1000 1000\n", stderr="", return_code=0)
        if " sandbox -- " in command:
            calls.append("check")
            args = shlex.split(command)
            assert args[:9] == [CAP_CODEX_BIN, "-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"',
                                "sandbox", "--", "python3", "-I"]
            assert "reader-example" not in command and "query.py" not in command
            if outcome == "timeout":
                raise TimeoutError("sensitive")
            return ExecResult(stdout="verified\n" if outcome != "extra" else "verified\nsensitive",
                              stderr="", return_code=int(outcome == "unavailable"))
        if CAP_CODEX_BIN + " exec " in command:
            calls.append("inference")
            assert "--sandbox workspace-write" in command
        return ExecResult(stdout="", stderr="", return_code=0)

    env.exec = execute
    agent = CapCodexAgent(logs_dir=tmp_path, model_name="openai/cat.cap_gateway.coding_astra", version="0.166.0",
                          reasoning_effort="high")
    run = agent.run("Use the assigned data", env, AgentContext())
    if outcome == "verified":
        asyncio.run(run)
        assert calls == ["check", "inference"]
        assert json.loads(receipt.read_text())["codex_sql_verified"] is True
    else:
        with pytest.raises(SandboxBuildFailedError) as error:
            asyncio.run(run)
        assert calls == ["check"] and "sensitive" not in str(error.value)
        assert "codex_sql_verified" not in json.loads(receipt.read_text())
    assert env.default_user is None


def test_cap_codex_agent_run_places_sandbox_flags_before_resume_last(tmp_path):
    env = _FakeEnv(installed_version="0.166.0")
    agent = CapCodexAgent(
        logs_dir=tmp_path,
        model_name="openai/cat.cap_gateway.coding_codex",
        version="0.166.0",
    )
    agent._resume = True
    asyncio.run(agent.run("continue", env, AgentContext()))

    run_call = next(c for c in env.exec_calls if f"{CAP_CODEX_BIN} exec" in c["command"])
    cmd = run_call["command"]
    assert cmd.index("--sandbox workspace-write") < cmd.index("resume --last")


def test_cap_codex_agent_run_bypass_mode_for_no_policy_tier(tmp_path):
    env = _FakeEnv(installed_version="0.166.0")
    agent = CapCodexAgent(
        logs_dir=tmp_path,
        model_name="openai/cat.cap_gateway.coding_codex",
        version="0.166.0",
        bypass_sandbox="true",
    )
    asyncio.run(agent.run("fix the bug", env, AgentContext()))

    run_call = next(c for c in env.exec_calls if f"{CAP_CODEX_BIN} exec" in c["command"])
    assert "--dangerously-bypass-approvals-and-sandbox" in run_call["command"]
    assert "--sandbox workspace-write" not in run_call["command"]


# ---- DatabricksSandboxEnvironment /etc/codex installation -------------------


class _CodexInstallSandbox(DatabricksSandboxEnvironment):
    def __init__(self, tmp_path: Path, **codex_kwargs):
        self.logger = SimpleNamespace(info=lambda *a, **k: None, warning=lambda *a, **k: None, error=lambda *a, **k: None)
        self._codex_managed_config = codex_kwargs.get("managed_config")
        self._codex_requirements = codex_kwargs.get("requirements")
        self._codex_model_catalog = codex_kwargs.get("model_catalog")
        self._mcp_servers = codex_kwargs.get("mcp_servers", [])
        self.uploaded: list[tuple[Path, str]] = []
        self.exec_calls: list[dict] = []

    async def upload_file(self, source_path, target_path: str) -> None:
        self.uploaded.append((Path(source_path), target_path))

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None) -> ExecResult:
        self.exec_calls.append({"command": command, "user": user})
        return ExecResult(stdout="ok\n", stderr="", return_code=0)


def test_sandbox_options_accept_codex_kwargs():
    opts = DatabricksSandboxOptions(
        codex_managed_config="/tmp/managed_config.toml",
        codex_requirements="/tmp/requirements.toml",
        codex_model_catalog="/tmp/model-catalog.json",
    )
    assert opts.codex_managed_config == "/tmp/managed_config.toml"
    assert opts.codex_requirements == "/tmp/requirements.toml"
    assert opts.codex_model_catalog == "/tmp/model-catalog.json"


def test_sandbox_installs_codex_files_root_owned_and_skips_claude_managed_mcp(tmp_path):
    mc = tmp_path / "managed_config.toml"
    req = tmp_path / "requirements.toml"
    cat = tmp_path / "model-catalog.json"
    for p in (mc, req, cat):
        p.write_text("x")

    env = _CodexInstallSandbox(
        tmp_path,
        managed_config=mc,
        requirements=req,
        model_catalog=cat,
        mcp_servers=[{"name": "system-ai-dbsql", "url": "https://h/ai-gateway/mcp-services/system.ai.dbsql"}],
    )
    asyncio.run(env._install_managed_mcp())
    assert env.uploaded == [], "Codex trials must not write /etc/claude-code/managed-mcp.json"

    asyncio.run(env._install_codex_settings())
    assert env.uploaded == [
        (mc, "/etc/codex/managed_config.toml"),
        (req, "/etc/codex/requirements.toml"),
        (cat, "/etc/codex/model-catalog.json"),
    ]
    assert len(env.exec_calls) == 1
    assert env.exec_calls[0]["user"] == "root"
    assert "chown root:root /etc/codex" in env.exec_calls[0]["command"]
    assert "chmod 0644" in env.exec_calls[0]["command"]
    assert "rm -f /etc/codex/requirements.toml" not in env.exec_calls[0]["command"]


def test_sandbox_removes_stale_codex_requirements_on_no_policy_tier(tmp_path):
    mc = tmp_path / "managed_config.toml"
    cat = tmp_path / "model-catalog.json"
    mc.write_text("x")
    cat.write_text("{}")

    env = _CodexInstallSandbox(tmp_path, managed_config=mc, requirements=None, model_catalog=cat)
    asyncio.run(env._install_codex_settings())
    assert [dst for _, dst in env.uploaded] == ["/etc/codex/managed_config.toml", "/etc/codex/model-catalog.json"]
    assert "rm -f /etc/codex/requirements.toml" in env.exec_calls[0]["command"]


# ---- harbor_job Codex config & requirements rendering -----------------------


@pytest.mark.parametrize("shell", ["sh", "bash"])
def test_codex_managed_config_renders_call_time_auth_and_runs_in_shell(tmp_path, shell):
    cfg = tmp_path / "databrickscfg"
    cfg.write_text("[DEFAULT]\nauth_type = pat\nhost = https://ws.example\ntoken = eyJhbGciOi.eyJzdWIi.c2ln\n")
    servers = harbor_job.trial_mcp("https://ws.example", ["system.ai.dbsql"])
    rendered = harbor_job.codex_managed_config("https://ws.example/", SANDBOX_TOKEN_COMMAND, servers)
    parsed = tomllib.loads(rendered)

    assert parsed["model_provider"] == "cap_gateway"
    assert parsed["analytics"] == {"enabled": False}
    prov = parsed["model_providers"]["cap_gateway"]
    assert prov["base_url"] == "https://ws.example/ai-gateway/codex/v1"
    assert prov["wire_api"] == "responses"
    assert "env_key" not in prov and "experimental_bearer_token" not in prov
    assert prov["auth"]["command"] == "sh"
    assert prov["auth"]["refresh_interval_ms"] == 300000
    # Run the model auth command in a real shell against the stand-in databrickscfg.
    model_tok = subprocess.run(
        [shell, "-c", prov["auth"]["args"][1].replace(CFG, str(cfg))],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    assert model_tok == "eyJhbGciOi.eyJzdWIi.c2ln"

    mcp_entry = parsed["mcp_servers"]["system-ai-dbsql"]
    assert mcp_entry["url"] == "https://ws.example/ai-gateway/mcp-services/system.ai.dbsql"
    assert mcp_entry["default_tools_approval_mode"] == "approve"
    assert "env_http_headers" not in mcp_entry
    mcp_headers = json.loads(
        subprocess.run(
            [shell, "-c", mcp_entry["http_headers_helper"].replace(CFG, str(cfg))],
            capture_output=True, text=True, check=True,
        ).stdout
    )
    assert mcp_headers == {"Authorization": "Bearer eyJhbGciOi.eyJzdWIi.c2ln"}


def test_codex_managed_config_rejects_bad_server_key_or_empty_token_cmd():
    with pytest.raises(ValueError, match="token_command"):
        harbor_job.codex_managed_config("https://ws.example", "   ", [])
    with pytest.raises(ValueError, match="invalid Codex MCP server table key"):
        harbor_job.codex_managed_config("https://ws.example", SANDBOX_TOKEN_COMMAND, [{"name": "bad.key", "url": "https://ws.example/m"}])


def test_codex_trial_requirements_preserves_standard_tier_and_swaps_mcp_identities():
    tier_file = REPO / "policies" / "codex" / "standard" / "requirements.toml"
    servers = harbor_job.trial_mcp("https://ws.example", ["system.ai.dbsql", "system.ai.genie_one_mcp"])
    rendered = harbor_job.codex_trial_requirements(tier_file, servers)
    parsed = tomllib.loads(rendered)

    assert parsed["model_catalog_json"] == "/etc/codex/model-catalog.json"
    assert parsed["allowed_sandbox_modes"] == ["read-only", "workspace-write"]
    assert parsed["allowed_approval_policies"] == ["untrusted", "on-request", "never"]
    assert parsed["allow_managed_hooks_only"] is True
    assert parsed["allow_remote_control"] is False
    assert parsed["check_for_update_on_startup"] is False
    assert parsed["marketplaces"] == {"restrict_to_allowed_sources": True}
    assert parsed["otel"] == {"metrics_exporter": "none"}
    assert parsed["feedback"] == {"enabled": False}
    assert parsed["mcp_servers"] == {
        "system-ai-dbsql": {"identity": {"url": "https://ws.example/ai-gateway/mcp-services/system.ai.dbsql"}},
        "system-ai-genie_one_mcp": {"identity": {"url": "https://ws.example/ai-gateway/mcp-services/system.ai.genie_one_mcp"}},
    }
    non_comment = "\n".join(line for line in rendered.splitlines() if not line.lstrip().startswith("#"))
    assert 'command = "ug"' not in non_comment

    # With zero MCP servers, emit an empty [mcp_servers] allowlist so no unlisted server can run.
    empty_parsed = tomllib.loads(harbor_job.codex_trial_requirements(tier_file, []))
    assert empty_parsed["mcp_servers"] == {}
    assert empty_parsed["allowed_sandbox_modes"] == ["read-only", "workspace-write"]


def test_write_codex_trial_settings_and_tier_validate_inputs(tmp_path):
    bad_cat = tmp_path / "bad.json"
    bad_cat.write_text('{"not_models": []}')
    with pytest.raises(ValueError, match="models"):
        harbor_job.write_codex_trial_settings(tmp_path / "out", "https://ws.example", SANDBOX_TOKEN_COMMAND, bad_cat, [])
    with pytest.raises(ValueError, match="missing"):
        harbor_job.write_codex_trial_settings(tmp_path / "out", "https://ws.example", SANDBOX_TOKEN_COMMAND, tmp_path / "nope.json", [])
    with pytest.raises(ValueError, match="missing"):
        harbor_job.write_codex_policy_tier(tmp_path / "empty-tier", tmp_path / "tier-out", [])


def test_write_codex_trial_settings_strips_otel_exporters_and_keeps_metrics_none_for_147(tmp_path):
    catalog = tmp_path / "model-catalog.json"
    catalog.write_text('{"models": [{"slug": "c.cap_gateway.coding_codex"}]}\n')

    # Case 1: [otel] table + [otel.trace_exporter.otlp-http] sub-table + exporter/endpoint keys
    cfg1 = tmp_path / "config-table.toml"
    cfg1.write_text(
        'approval_policy = "on-request"\n'
        "\n"
        "[otel]\n"
        'metrics_exporter = "none"\n'
        'exporter = "otlp-http"\n'
        'endpoint = "https://ws.example/ai-gateway/otel/v1/traces"\n'
        "\n"
        "[otel.trace_exporter.otlp-http]\n"
        'endpoint = "http://127.0.0.1:4318/v1/traces"\n'
        'protocol = "binary"\n'
        "\n"
        "[features]\n"
        "fast_mode = true\n"
    )
    out1 = harbor_job.write_codex_trial_settings(tmp_path / "out1", "https://ws.example", SANDBOX_TOKEN_COMMAND, catalog, [], cfg1)
    parsed1 = tomllib.loads((out1 / "config.toml").read_text(encoding="utf-8"))
    assert parsed1["approval_policy"] == "on-request"
    assert parsed1["features"] == {"fast_mode": True}
    assert parsed1["otel"] == {"metrics_exporter": "none"}

    # Case 2: dotted top-level otel.trace_exporter / otel.endpoint keys alongside metrics_exporter
    cfg2 = tmp_path / "config-dotted.toml"
    cfg2.write_text(
        'otel.metrics_exporter = "none"\n'
        'otel.endpoint = "https://ws.example/ai-gateway/otel/v1/traces"\n'
        'otel.trace_exporter = { otlp-http = { endpoint = "http://127.0.0.1:4318/v1/traces" } }\n'
    )
    out2 = harbor_job.write_codex_trial_settings(tmp_path / "out2", "https://ws.example", SANDBOX_TOKEN_COMMAND, catalog, [], cfg2)
    parsed2 = tomllib.loads((out2 / "config.toml").read_text(encoding="utf-8"))
    assert parsed2["otel"] == {"metrics_exporter": "none"}


def test_plan_arm_for_codex_with_and_without_policy_tier(tmp_path):
    catalog = tmp_path / "model-catalog.json"
    catalog.write_text('{"models": [{"slug": "c.cap_gateway.coding_codex"}]}\n')
    tier_dir = REPO / "policies" / "codex" / "standard"
    args = SimpleNamespace(
        agent="codex",
        agent_version="0.166.0",
        agent_kwarg=["reasoning_effort=medium"],
        policy_tier=str(tier_dir),
        policy_tier_kwarg=[],
        claude_settings=[],
        developer_settings=None,
        codex_model_catalog=str(catalog),
        suite="suites/smoke.yaml",
        dataset=None,
        include=[],
        task="hello-world/hello-world",
        attempts=2,
        n_concurrent=1,
        image_schema="c.cap_images",
    )
    run_id = f"job-codex-unit-{tmp_path.name}"
    arm = arms_.Arm(name="current", run_id=run_id, model="openai/c.cap_gateway.coding_codex", skills=[], mcp_servers=["system.ai.dbsql"], variant="")
    local_out = Path("/tmp/harbor-jobs") / run_id
    try:
        plan = harbor_job.plan_arm(args, arm, ["system.ai.dbsql"], [], True, "https://ws.example", SANDBOX_TOKEN_COMMAND, 1)
        assert "-a" in plan.cmd and plan.cmd[plan.cmd.index("-a") + 1] == harbor_job.CAP_CODEX_AGENT_PATH
        assert "version=0.166.0" in plan.cmd
        assert "reasoning_effort=medium" in plan.cmd
        assert "bypass_sandbox=true" not in plan.cmd
        assert not any(tok.startswith("claude_settings_dirs=") for tok in plan.cmd)
        assert any(tok.startswith("codex_managed_config=") for tok in plan.cmd)
        assert any(tok.startswith("codex_model_catalog=") for tok in plan.cmd)
        assert any(tok.startswith("codex_requirements=") for tok in plan.cmd)
        assert any(tok.startswith("mcp_servers=") for tok in plan.cmd)
        assert digest([Path(d) for d in plan.settings_dirs]) is not None
    finally:
        harbor_job.shutil.rmtree(local_out, ignore_errors=True)

    # Without policy tier (no-policy-tier control)
    run_id2 = f"job-codex-notier-{tmp_path.name}"
    arm2 = arms_.Arm(name="current", run_id=run_id2, model="openai/c.cap_gateway.coding_codex", skills=[], mcp_servers=[], variant="no-policy-tier")
    local_out2 = Path("/tmp/harbor-jobs") / run_id2
    try:
        plan2 = harbor_job.plan_arm(args, arm2, [], [], False, "https://ws.example", SANDBOX_TOKEN_COMMAND, 1)
        assert "bypass_sandbox=true" in plan2.cmd
        assert not any(tok.startswith("codex_requirements=") for tok in plan2.cmd)
        assert any(tok.startswith("codex_managed_config=") for tok in plan2.cmd)
    finally:
        harbor_job.shutil.rmtree(local_out2, ignore_errors=True)


def test_harbor_job_refuses_codex_without_model_catalog_before_workspace(monkeypatch):
    tier_dir = REPO / "policies" / "codex" / "standard"
    argv = [
        "harbor_job.py", "--agent", "codex", "--model", "openai/c.cap_gateway.coding_codex",
        "--policy-tier", str(tier_dir),
        "--code-dir", ".", "--volume", "/tmp/v", "--trial-secret", "c.s.cap_trial_oauth", "--trial-client-id", "app",
    ]
    monkeypatch.setattr(sys, "argv", argv)
    monkeypatch.setattr(harbor_job, "WorkspaceClient", lambda *a, **k: pytest.fail("reached the workspace"))
    with pytest.raises(SystemExit) as exc:
        harbor_job.main()
    assert exc.value.code == 2


def test_harbor_job_refuses_codex_without_policy_tier_unless_no_policy_tier_variant(monkeypatch, tmp_path):
    catalog = tmp_path / "model-catalog.json"
    catalog.write_text('{"models": [{"slug": "c.cap_gateway.coding_codex"}]}\n')
    base = [
        "harbor_job.py", "--agent", "codex", "--model", "openai/c.cap_gateway.coding_codex",
        "--codex-model-catalog", str(catalog), "--code-dir", ".", "--volume", "/tmp/v",
        "--trial-secret", "c.s.cap_trial_oauth", "--trial-client-id", "app",
    ]
    monkeypatch.setattr(sys, "argv", base)
    monkeypatch.setattr(harbor_job, "WorkspaceClient", lambda *a, **k: pytest.fail("reached the workspace"))
    with pytest.raises(SystemExit) as exc:
        harbor_job.main()
    assert exc.value.code == 2

    # With --variant no-policy-tier, the refusal guard passes and proceeds to WorkspaceClient.
    reached = []

    class _StopAtWorkspace(RuntimeError):
        pass

    def _stop(*_a, **_k):
        reached.append(True)
        raise _StopAtWorkspace

    monkeypatch.setattr(sys, "argv", base + ["--variant", "no-policy-tier"])
    monkeypatch.setattr(harbor_job, "WorkspaceClient", _stop)
    with pytest.raises(_StopAtWorkspace):
        harbor_job.main()
    assert reached == [True]


# ---- results.py Codex model_mismatches --------------------------------------


def test_codex_model_and_model_mismatches_detect_wrong_model(tmp_path):
    trial = tmp_path / "2026-11-29__18-00-00" / "t__abc"
    rollout = trial / "agent" / "sessions" / "2026" / "11" / "29" / "rollout-2026-11-29T18-00-00-11111111-2222-3333-4444-555555555555.jsonl"
    rollout.parent.mkdir(parents=True)
    rollout.write_text(
        json.dumps({"type": "session_meta", "payload": {"id": "11111111-2222-3333-4444-555555555555"}}) + "\n"
        + json.dumps({"type": "turn_context", "payload": {"model": "c.cap_gateway.wrong_model"}}) + "\n"
    )
    assert codex_model(trial) == "c.cap_gateway.wrong_model"
    assert init_model(trial) == "c.cap_gateway.wrong_model"

    result_payload = {
        "id": "11111111-2222-3333-4444-555555555555",
        "task_name": "t",
        "trial_name": "t__abc",
        "trial_uri": "file:///tmp/t__abc",
        "task_id": {"path": "/tmp/t"},
        "task_checksum": "0" * 64,
        "config": {
            "task": {"path": "/tmp/t"},
            "agent": {"name": "codex", "model_name": "openai/c.cap_gateway.coding_codex"},
            "environment": {},
            "verifier": {},
        },
        "agent_info": {
            "name": "codex",
            "version": "0.166.0",
            "model_info": {"name": "c.cap_gateway.coding_codex", "provider": "openai"},
        },
        "started_at": "2026-11-29T18:00:00Z",
        "finished_at": "2026-11-29T18:01:00Z",
    }
    (trial / "result.json").write_text(json.dumps(result_payload))
    wrong = model_mismatches(tmp_path)
    assert len(wrong) == 1
    assert "asked c.cap_gateway.coding_codex, ran c.cap_gateway.wrong_model" in wrong[0]

    # Matching model produces zero mismatches.
    rollout.write_text(json.dumps({"type": "turn_context", "payload": {"model": "c.cap_gateway.coding_codex"}}) + "\n")
    assert model_mismatches(tmp_path) == []


def test_controlled_policy_removes_shell_network_and_asset_details_only(tmp_path):
    from cap_harbor.arms import ONTOLOGY_SERVER, ONTOLOGY_TOOLS
    from cap_harbor.reader_tool import MCP_TOOLS

    host = "https://test.workspace.example"
    servers = harbor_job.trial_mcp(host, [ONTOLOGY_SERVER])
    settings = tmp_path / "codex-settings"
    settings.mkdir()
    managed = settings / "managed_config.toml"
    managed.write_text(harbor_job.codex_managed_config(host, SANDBOX_TOKEN_COMMAND, servers, mcp_tools=ONTOLOGY_TOOLS))
    before = tomllib.loads(managed.read_text())
    tier = harbor_job.write_codex_policy_tier(REPO / "policies/codex/standard", tmp_path / "codex-policy-tier", servers)
    requirements = tier / "requirements.toml"
    published = requirements.read_bytes()
    plan = SimpleNamespace(local_out=tmp_path, settings_dirs=[str(settings), str(tier)])
    reader_sql.bind_policy(plan, host, controlled=True)
    assert plan.verify_codex_sql and plan.controlled_query and requirements.read_bytes() == published
    after = tomllib.loads(managed.read_text())
    assert after.pop("sandbox_workspace_write") == {"network_access": False}
    server, = after["mcp_servers"].values()
    assert server["enabled_tools"] == list(MCP_TOOLS) == sorted(server["tools"])
    original, = before["mcp_servers"].values()
    original["enabled_tools"].remove("ontology_get_asset_info")
    del original["tools"]["ontology_get_asset_info"]
    assert after == before
    text = managed.read_text()
    for changed in (text.replace("network_access = false", "network_access = true"), text.replace("network_access = false", "network_access = 0"),
                    text.replace('enabled_tools = ["', 'enabled_tools = ["ontology_get_asset_info", "'),
                    text + '[shell_environment_policy.set]\nX = "1"\n'):
        managed.write_text(changed)
        with pytest.raises(ReaderError):
            reader_sql.verify_policy(host, managed, requirements, controlled=True)
    managed.write_text(text)
    with pytest.raises(ReaderError):
        reader_sql.verify_policy(host, managed, requirements)  # The two policies are never interchangeable.
    with pytest.raises(ReaderError):
        reader_sql.bind_policy(plan, host, controlled=True)


@pytest.mark.parametrize("answered", [True, False])
def test_controlled_check_runs_in_the_agent_shell_and_needs_the_trusted_reader(tmp_path, answered):
    from cap_harbor import reader_tool

    trial = tmp_path / "trial"
    trial.mkdir()
    receipt = trial / "runtime-evidence.json"
    receipt.write_text(json.dumps({"trial": trial.name, "arm": "current", "tools_list_verified": True}))
    env = object.__new__(DatabricksSandboxEnvironment)
    env._restricted, env._codex_managed_config, env._trial_arm = True, tmp_path / "settings", "current"
    env._studio_source = '{"catalog":"original","controlled_query":"' + "a" * 64 + '","warehouse":"0123456789abcdef"}'
    env._client = SimpleNamespace(config=SimpleNamespace(host="https://workspace.example", client_id="reader-example"))
    env.trial_paths = SimpleNamespace(trial_dir=trial)
    env.default_user = reader_sql.READER_USER
    env._query_client = "/app/query.py"
    env._reader_tool = SimpleNamespace(verified=answered)

    async def execute(command, **opts):
        assert opts["timeout_sec"] > 40  # A synchronous command could never be answered.
        args = shlex.split(command)
        assert args[:7] == [CAP_CODEX_BIN, "-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"', "sandbox", "--"]
        assert args[-4:-1] == ["workspace.example", "/app/query.py", reader_tool.DIGEST] and "reader-example" not in command
        return ExecResult(stdout="verified\n", stderr="", return_code=0)
    env.exec = execute
    check = env.verify_codex_query(CAP_CODEX_BIN, {})
    if not answered:
        # The Sandbox printing the marker proves nothing on its own.
        with pytest.raises(SandboxBuildFailedError):
            asyncio.run(check)
        assert "controlled_query" not in receipt.read_text()
        return
    asyncio.run(check)
    assert json.loads(receipt.read_text())["controlled_query"] == {
        "version": reader_tool.VERSION, "client": reader_tool.DIGEST, "enabled_tools": list(reader_tool.MCP_TOOLS)}
