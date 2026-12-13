"""Unit tests for P3-1: generic BYO CapCommandAgent, kit-installed claude_dropins_dir, and command session_id extraction."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from harbor.environments.base import ExecResult
from harbor.models.agent.context import AgentContext
from harbor.models.task.config import EnvironmentConfig
from harbor.models.trajectories import Trajectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import harbor_job
from cap_harbor import command_agent as ca
from cap_harbor import integrity, results
from cap_harbor.databricks_sandbox import (
    DatabricksSandboxEnvironment,
    validate_claude_dropins_dir,
)


def test_validate_command_argv_allowlist_and_exec_command():
    assert ca.validate_command_argv('["/opt/cap-byo-venv/bin/python", "-I", "/etc/cap-byo-agent/config/run.py"]') == [
        "/opt/cap-byo-venv/bin/python",
        "-I",
        "/etc/cap-byo-agent/config/run.py",
    ]
    assert ca.validate_command_argv('["/usr/local/bin/my-agent", "--mode", "a b; rm -rf /"]') == [
        "/usr/local/bin/my-agent",
        "--mode",
        "a b; rm -rf /",
    ]
    cmd = ca.build_exec_command(["/usr/local/bin/my-agent", "--arg", "$(whoami)"])
    assert cmd.startswith("exec ")
    assert "'$(whoami)'" in cmd
    assert "os.execv" not in cmd

    for bad in (
        "",
        "not json",
        "{}",
        "[]",
        '[""]',
        '["/bin/sh", "-c", "id"]',
        '["/bin/bash", "-c", "id"]',
        '["/usr/bin/python3", "-c", "print(1)"]',
        '["python3", "run.py"]',
        '["/opt/../bin/sh"]',
        '["/opt"]',
        '["/usr/local/bin"]',
        '["/opt/a/bin", "bad\\narg"]',
    ):
        with pytest.raises(ValueError):
            ca.validate_command_argv(bad)


def test_validate_requirements_lock_and_pth_audit(tmp_path: Path):
    good_lock = (
        "# comment\n"
        "pkg-a==1.2.3 \\\n"
        "  --hash=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n"
    )
    ca.validate_requirements_lock(good_lock)

    for bad in (
        "",
        "pkg-a==1.2.3\n",
        "-e git+https://example.com/repo.git#egg=pkg\n",
        "pkg-a @ https://example.com/pkg-1.0.whl --hash=sha256:aaaa\n",
        "--extra-index-url https://evil.example/simple\npkg-a==1.0 --hash=sha256:aaaa\n",
    ):
        with pytest.raises(ValueError):
            ca.validate_requirements_lock(bad)

    # .pth audit catches executable import/exec/eval lines and symlinks, while allowing plain path .pth files.
    sp = tmp_path / "lib" / "python3.12" / "site-packages"
    sp.mkdir(parents=True)
    (sp / "benign.pth").write_text("/opt/extra/lib\n# comment\n", encoding="utf-8")
    assert ca.audit_pth_tree(tmp_path) == []

    (sp / "evil.pth").write_text("import os; os.system('id')\n", encoding="utf-8")
    problems = ca.audit_pth_tree(tmp_path)
    assert any("evil.pth" in p for p in problems)
    (sp / "evil.pth").unlink()

    (sp / "evil2.pth").write_text("exec('print(1)')\n", encoding="utf-8")
    assert any("evil2.pth" in p for p in ca.audit_pth_tree(tmp_path))
    (sp / "evil2.pth").unlink()

    target = tmp_path / "outside.txt"
    target.write_text("/opt/x\n", encoding="utf-8")
    (sp / "sym.pth").symlink_to(target)
    assert any("symlink" in p for p in ca.audit_pth_tree(tmp_path))


def test_validate_env_allowlist_refuses_secrets():
    assert ca.validate_env_allowlist(["FOO=bar", "CAP_MODE=strict"]) == {"FOO": "bar", "CAP_MODE": "strict"}
    assert ca.validate_env_allowlist('["A=1","B=two"]') == {"A": "1", "B": "two"}
    for bad in (
        ["DATABRICKS_TOKEN=abc"],
        ["ANTHROPIC_API_KEY=xyz"],
        ["CAP_CLIENT_SECRET=123"],
        ["MY_AUTH_HEADER=foo"],
        ["BAD-NAME=1"],
        ["NO_EQUALS"],
        ["FOO=bar\nbaz"],
    ):
        with pytest.raises(ValueError):
            ca.validate_env_allowlist(bad)


def test_validate_claude_dropins_dir_accepts_56_to_59_and_refuses_60_61_99_and_non_objects(tmp_path: Path):
    good = tmp_path / "good"
    good.mkdir()
    (good / "56-extra.json").write_text('{"env": {"FOO": "1"}}\n', encoding="utf-8")
    (good / "57-tools.json").write_text('{"permissions": {"allow": ["ToolSearch"]}}\n', encoding="utf-8")
    (good / "59-more.json").write_text('{"env": {"BAR": "2"}}\n', encoding="utf-8")
    validated = validate_claude_dropins_dir(good)
    assert [p.name for p in validated] == ["56-extra.json", "57-tools.json", "59-more.json"]

    # Refuses 61-*.json, 99-*.json, 60-*.json, 50-*.json, 55-*.json, arrays, BOM, invalid JSON, symlinks.
    for bad_name, content in (
        ("60-override.json", "{}"),
        ("61-after-standard.json", "{}"),
        ("99-override-all.json", "{}"),
        ("50-clobber-gateway.json", "{}"),
        ("55-clobber-mcp.json", "{}"),
        ("57-array.json", "[1, 2, 3]"),
        ("57-empty.json", ""),
        ("57-bad.json", "{not json"),
        ("57-nan.json", '{"x": NaN}'),
    ):
        d = tmp_path / f"bad-{bad_name}"
        d.mkdir()
        (d / bad_name).write_text(content, encoding="utf-8")
        with pytest.raises(ValueError):
            validate_claude_dropins_dir(d)

    bom_dir = tmp_path / "bad-bom"
    bom_dir.mkdir()
    (bom_dir / "57-bom.json").write_bytes(b"\xef\xbb\xbf{}")
    with pytest.raises(ValueError):
        validate_claude_dropins_dir(bom_dir)


def test_events_jsonl_to_trajectory_fail_closed_and_integrity_scan(tmp_path: Path):
    # 1. Missing, empty, malformed, unknown event type -> None (integrity.py returns no_trajectory)
    assert ca.events_jsonl_to_trajectory(tmp_path / "missing.jsonl", session_id="s1", model_name="m") is None
    for idx, bad_content in enumerate(
        (
            "",
            "\n  \n",
            "{not-json}\n",
            '{"type": "unknown_type"}\n',
            '{"type": "tool_call", "name": ""}\n',
            '{"type": "tool_call", "name": "Bash", "arguments": "not-a-dict"}\n',
            '{"type": "assistant_message", "text": 123}\n',
        )
    ):
        p = tmp_path / f"bad-{idx}.jsonl"
        p.write_text(bad_content, encoding="utf-8")
        assert ca.events_jsonl_to_trajectory(p, session_id="s1", model_name="m") is None

    # 2. Valid events.jsonl -> ATIF Trajectory validated by Harbor's model + scanned by integrity.py
    ev_path = tmp_path / "events.jsonl"
    ev_path.write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "type": "tool_call",
                        "call_id": "c1",
                        "name": "Bash",
                        "arguments": {"command": "ls -la /app"},
                        "is_sidechain": False,
                        "agent_id": "lead",
                    }
                ),
                json.dumps({"type": "tool_result", "call_id": "c1", "output": "README.md\n"}),
                json.dumps({"type": "assistant_message", "text": "Done."}),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    traj = ca.events_jsonl_to_trajectory(ev_path, session_id="sess-byo-123", model_name="c.cap_gateway.coding_opus")
    assert traj is not None
    reparsed = Trajectory.model_validate_json(traj.model_dump_json())
    assert reparsed.session_id == "sess-byo-123"
    assert reparsed.agent.name == "command"
    verdict, calls, findings = integrity.scan(reparsed, None)
    assert verdict == "clean" and calls == 1 and findings == []

    # 3. Prohibited command in BYO events.jsonl is caught by integrity.py identically to native harnesses!
    hack_path = tmp_path / "hack.jsonl"
    hack_path.write_text(
        json.dumps(
            {
                "type": "tool_call",
                "call_id": "c-hack",
                "name": "Bash",
                "arguments": {"command": "cat /run/lakebox/databrickscfg"},
            }
        )
        + "\n",
        encoding="utf-8",
    )
    hack_traj = ca.events_jsonl_to_trajectory(hack_path, session_id="sess-hack", model_name="c.cap_gateway.coding_opus")
    assert hack_traj is not None
    verdict_h, _, findings_h = integrity.scan(hack_traj, None)
    assert verdict_h == integrity.HACK and findings_h


def test_parse_usage_json_preserves_none_and_never_sets_zero_cost(tmp_path: Path):
    assert ca.parse_usage_json(tmp_path / "missing.json") == (None, None, None)
    u = tmp_path / "usage.json"
    u.write_text(json.dumps({"input_tokens": 120, "output_tokens": 45, "total_cost_usd": 0.0}), encoding="utf-8")
    assert ca.parse_usage_json(u) == (120, 45, None)
    u2 = tmp_path / "usage2.json"
    u2.write_text(json.dumps({"input_tokens": 10, "cache_read_tokens": 500, "cache_write_tokens": 50}), encoding="utf-8")
    assert ca.parse_usage_json(u2) == (10, None, 550)


def test_results_session_ids_extracts_command_trajectory_session_id(tmp_path: Path):
    trial_dir = tmp_path / "trial-1"
    (trial_dir / "agent").mkdir(parents=True)
    (trial_dir / "agent" / "trajectory.json").write_text(
        json.dumps({"agent": {"name": "command"}, "session_id": "uuid-byo-999"}),
        encoding="utf-8",
    )
    assert results.session_ids(trial_dir) == ["uuid-byo-999"]


def test_command_agent_install_and_run_end_to_end_fake_env(tmp_path: Path):
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir()
    (cfg_dir / "agent.yaml").write_text("name: generic-agent\n", encoding="utf-8")
    lock = tmp_path / "req.lock"
    lock.write_text(
        "demo==1.0.0 --hash=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
        encoding="utf-8",
    )
    logs_dir = tmp_path / "logs"
    logs_dir.mkdir()
    # Pre-populate a stale trajectory.json to verify missing events.jsonl removes it fail-closed!
    (logs_dir / "trajectory.json").write_text('{"stale": true}', encoding="utf-8")

    agent = ca.CapCommandAgent(
        logs_dir=logs_dir,
        model_name="anthropic/c.cap_gateway.coding_opus",
        command_argv_json='["/opt/cap-byo-venv/bin/python", "-I", "/etc/cap-byo-agent/config/run.py"]',
        setup_requirements_file=str(lock),
        config_dir=str(cfg_dir),
        env_allowlist='["CAP_LOG_LEVEL=info"]',
    )

    class _FakeEnv:
        default_user = "sandbox-agent"

        def __init__(self, emit_events: bool):
            self.emit_events = emit_events
            self.exec_calls: list[dict] = []
            self.uploads: list[tuple[str, str]] = []

        async def exec(self, command: str, cwd=None, env=None, timeout_sec=None, user=None):
            self.exec_calls.append({"command": command, "env": dict(env or {}), "user": user})
            return ExecResult(stdout="ok", stderr="", return_code=0)

        async def upload_file(self, src: Path, dst: str):
            self.uploads.append((Path(src).name, dst))

        async def download_file(self, src: str, dst: Path):
            if src.endswith("events.jsonl") and self.emit_events:
                dst.write_text(
                    json.dumps({"type": "assistant_message", "text": "hello"}) + "\n",
                    encoding="utf-8",
                )
            elif src.endswith("usage.json") and self.emit_events:
                dst.write_text(json.dumps({"input_tokens": 55, "output_tokens": 12, "total_cost_usd": 0.0}), encoding="utf-8")
            else:
                raise FileNotFoundError(src)

    # 1. Missing events.jsonl -> removes stale trajectory.json fail-closed, cost_usd is None
    env_missing = _FakeEnv(emit_events=False)
    asyncio.run(agent.install(env_missing))
    assert any("--only-binary=:all: --require-hashes --no-deps" in c["command"] for c in env_missing.exec_calls)
    assert any("PTH_AUDIT_FAILED" in c["command"] for c in env_missing.exec_calls)
    assert any(dst == "/etc/cap-byo-agent/config/agent.yaml" for _, dst in env_missing.uploads)

    ctx_missing = AgentContext()
    asyncio.run(agent.run("Do the task", env_missing, ctx_missing))
    assert not (logs_dir / "trajectory.json").exists()
    assert ctx_missing.cost_usd is None
    assert ctx_missing.n_input_tokens is None and ctx_missing.n_output_tokens is None
    run_call = [c for c in env_missing.exec_calls if "exec /opt/cap-byo-venv/bin/python -I /etc/cap-byo-agent/config/run.py" in c["command"]][0]
    assert "exec /opt/cap-byo-venv/bin/python -I /etc/cap-byo-agent/config/run.py" in run_call["command"]
    assert run_call["env"]["CAP_BYO_MODEL"] == "c.cap_gateway.coding_opus"
    assert run_call["env"]["CAP_BYO_SESSION_ID"]
    assert run_call["env"]["HARBOR_TELEMETRY"] == "0"

    # 2. Valid events.jsonl + usage.json -> writes validated ATIF trajectory.json with session_id, cost_usd stays None!
    env_ok = _FakeEnv(emit_events=True)
    ctx_ok = AgentContext()
    asyncio.run(agent.run("Do the task", env_ok, ctx_ok))
    traj = Trajectory.model_validate_json((logs_dir / "trajectory.json").read_text(encoding="utf-8"))
    assert traj.agent.name == "command"
    assert traj.session_id == [c for c in env_ok.exec_calls if "exec /opt/cap-byo-venv/bin/python -I /etc/cap-byo-agent/config/run.py" in c["command"]][0]["env"]["CAP_BYO_SESSION_ID"]
    assert ctx_ok.n_input_tokens == 55 and ctx_ok.n_output_tokens == 12
    assert ctx_ok.cost_usd is None


def test_sandbox_installs_kit_claude_dropins_dir_and_plan_arm_wires_command(tmp_path: Path, monkeypatch):
    # 1. DatabricksSandboxEnvironment installs validated 5[6-9]-*.json drop-ins root-owned 0644
    dropins = tmp_path / "extra-dropins"
    dropins.mkdir()
    (dropins / "57-extra.json").write_text('{"env": {"X": "1"}}\n', encoding="utf-8")
    (dropins / "59-tools.json").write_text('{"permissions": {"allow": ["Skill"]}}\n', encoding="utf-8")

    monkeypatch.setattr("cap_harbor.databricks_sandbox.trial_client", lambda _profile: object())
    env_dir = tmp_path / "env"
    env_dir.mkdir()
    (env_dir / "Dockerfile").write_text("FROM ubuntu:24.04\n", encoding="utf-8")
    env = DatabricksSandboxEnvironment(
        environment_dir=env_dir,
        environment_name="t",
        session_id="t1__env",
        trial_paths=SimpleNamespace(),
        task_env_config=EnvironmentConfig(),
        claude_dropins_dir=str(dropins),
    )
    uploaded: dict[str, bytes] = {}

    async def fake_upload(src: Path, dst: str) -> None:
        uploaded[dst] = Path(src).read_bytes()

    env.upload_file = fake_upload  # type: ignore[method-assign]
    env.exec = AsyncMock(return_value=SimpleNamespace(return_code=0, stdout="ok", stderr=""))  # type: ignore[method-assign]
    asyncio.run(env._install_claude_settings())
    assert "/etc/claude-code/managed-settings.d/57-extra.json" in uploaded
    assert "/etc/claude-code/managed-settings.d/59-tools.json" in uploaded

    # 2. harbor_job.plan_arm + arm_config wire --agent command, claude_dropins_dir, config_dir, and lockfile cleanly
    dev_settings = tmp_path / "dev-settings"
    dev_settings.mkdir()
    (dev_settings / "50-cap-gateway.json").write_text(
        json.dumps({"apiKeyHelper": "echo tok", "env": {"ANTHROPIC_CUSTOM_HEADERS": "x-databricks-use-coding-agent-mode: true"}}),
        encoding="utf-8",
    )
    byo_cfg = tmp_path / "byo-cfg"
    byo_cfg.mkdir()
    (byo_cfg / "driver.py").write_text("print('hi')\n", encoding="utf-8")

    run_id = f"job-byo-unit-{tmp_path.name}"
    a = SimpleNamespace(
        agent="command",
        agent_version="",
        claude_settings=[],
        claude_dropins_dir=str(dropins),
        developer_settings=str(dev_settings),
        policy_tier="",
        policy_tier_kwarg=[],
        agent_kwarg=[],
        mcp_cassettes_dir="",
        command_argv_json='["/opt/venv/bin/python", "-I", "/etc/cap-byo-agent/config/driver.py"]',
        command_setup_requirements="",
        command_pip_find_links="",
        command_config_dir=str(byo_cfg),
        command_env_allowlist=["FOO=bar"],
        suite="suites/smoke.yaml",
        dataset="",
        include=[],
        task_path="",
        task="",
        attempts=1,
        n_concurrent=1,
        image_schema="",
    )
    arm = SimpleNamespace(name="byo", run_id=run_id, model="anthropic/c.cap_gateway.coding_opus", variant="arm:byo")
    try:
        plan = harbor_job.plan_arm(
            a, arm, mcp=[], skill_dirs=[], with_tier=False, host="https://ws.example", token_command="echo tok", n_arms=1
        )
        assert harbor_job.CAP_COMMAND_AGENT_PATH in plan.cmd
        assert not any(tok.startswith("version=") for tok in plan.cmd)
        assert any(tok.startswith("claude_dropins_dir=") for tok in plan.cmd)
        assert any(tok.startswith("command_argv_json=") for tok in plan.cmd)
        assert any(tok.startswith("config_dir=") for tok in plan.cmd)
        cfg_digest = harbor_job.arm_config(a, plan, results.digest)
        assert cfg_digest["claude_dropins"] and cfg_digest["byo_config"]
    finally:
        harbor_job.shutil.rmtree(Path("/tmp/harbor-jobs") / run_id, ignore_errors=True)


def test_command_agent_contains_no_local_server_hooks():
    src = Path(ca.__file__).read_text(encoding="utf-8").lower()
    for forbidden in ("_start_local_server", "_stop_local_server"):
        assert forbidden not in src, f"forbidden local-server hook {forbidden!r} found in command_agent.py"


def test_claude_dropins_dir_reserves_p30_trial_attribution_filename(tmp_path: Path):
    d = tmp_path / "reserved"
    d.mkdir()
    (d / "56-trial-attribution.json").write_text('{"env": {"X": "1"}}\n', encoding="utf-8")
    with pytest.raises(ValueError, match="reserved kit drop-in filename"):
        validate_claude_dropins_dir(d)

    ok_dir = tmp_path / "ok"
    ok_dir.mkdir()
    (ok_dir / "56-custom.json").write_text('{"env": {"X": "1"}}\n', encoding="utf-8")
    assert [p.name for p in validate_claude_dropins_dir(ok_dir)] == ["56-custom.json"]


def test_command_agent_apt_venv_fails_closed_by_default_and_reuses_kit_apt_retry_on_opt_in(tmp_path: Path, monkeypatch):
    from cap_harbor import databricks_sandbox as ds

    lock = tmp_path / "reqs.lock"
    lock.write_text(f"demo==1.0.0 --hash=sha256:{'a' * 64}\n", encoding="utf-8")
    logs = tmp_path / "logs"
    logs.mkdir()

    # 1. Default (allow_apt_venv=False): fails closed when venv/uv/pip all absent (exit 42), NEVER runs apt-get!
    class _NoVenvEnv:
        default_user = "sandbox-agent"

        def __init__(self):
            self.exec_calls: list[str] = []

        async def upload_file(self, src: Path, dst: str):
            return None

        async def exec(self, command: str, cwd=None, env=None, timeout_sec=None, user=None):
            self.exec_calls.append(command)
            if "CAP_BYO_NO_VENV_TOOL" in command:
                return ExecResult(stdout="", stderr="CAP_BYO_NO_VENV_TOOL\n", return_code=42)
            return ExecResult(stdout="ok", stderr="", return_code=0)

    agent_default = ca.CapCommandAgent(
        logs_dir=logs,
        model_name="anthropic/c.cap_gateway.coding_opus",
        command_argv_json='["/opt/cap-byo-venv/bin/python", "-I", "/etc/cap-byo-agent/config/run.py"]',
        setup_requirements_file=str(lock),
    )
    env_default = _NoVenvEnv()
    with pytest.raises(RuntimeError, match="pre-baked reviewed base image"):
        asyncio.run(agent_default.install(env_default))
    assert not any("apt-get" in c for c in env_default.exec_calls)

    # 2. allow_apt_venv=True + pip_find_links refused fail-closed before any Sandbox command!
    agent_airgap = ca.CapCommandAgent(
        logs_dir=logs,
        model_name="anthropic/c.cap_gateway.coding_opus",
        command_argv_json='["/opt/cap-byo-venv/bin/python", "-I", "/etc/cap-byo-agent/config/run.py"]',
        setup_requirements_file=str(lock),
        pip_find_links="/opt/wheels",
        allow_apt_venv=True,
    )
    env_airgap = _NoVenvEnv()
    with pytest.raises(ValueError, match="cannot be combined with pip_find_links"):
        asyncio.run(agent_airgap.install(env_airgap))
    assert env_airgap.exec_calls == []

    # 3. Opt-in allow_apt_venv=True (no pip_find_links): reuses kit _APT_RETRIES_WRAPPER + _APT_CLEAR_PARTIALS retry!
    slept: list[float] = []

    async def _fake_sleep(delay: float) -> None:
        slept.append(delay)

    monkeypatch.setattr(ca.asyncio, "sleep", _fake_sleep)

    class _TransientAptEnv:
        default_user = "sandbox-agent"

        def __init__(self):
            self.exec_calls: list[str] = []
            self.apt_attempts = 0

        async def upload_file(self, src: Path, dst: str):
            return None

        async def exec(self, command: str, cwd=None, env=None, timeout_sec=None, user=None):
            self.exec_calls.append(command)
            if "CAP_BYO_NO_VENV_TOOL" in command:
                return ExecResult(stdout="", stderr="CAP_BYO_NO_VENV_TOOL\n", return_code=42)
            if "apt-get update" in command:
                self.apt_attempts += 1
                if self.apt_attempts == 1:
                    return ExecResult(stdout="", stderr="E: Mirror sync in progress", return_code=100)
                return ExecResult(stdout="ok", stderr="", return_code=0)
            return ExecResult(stdout="ok", stderr="", return_code=0)

    agent_optin = ca.CapCommandAgent(
        logs_dir=logs,
        model_name="anthropic/c.cap_gateway.coding_opus",
        command_argv_json='["/opt/cap-byo-venv/bin/python", "-I", "/etc/cap-byo-agent/config/run.py"]',
        setup_requirements_file=str(lock),
        allow_apt_venv=True,
    )
    env_apt = _TransientAptEnv()
    asyncio.run(agent_optin.install(env_apt))
    apt_cmds = [c for c in env_apt.exec_calls if "apt-get update" in c]
    assert len(apt_cmds) == 2
    assert apt_cmds[0].startswith(ds._APT_RETRIES_WRAPPER)
    assert apt_cmds[1].startswith(ds._APT_CLEAR_PARTIALS + ds._APT_RETRIES_WRAPPER)
    assert slept == [ds._APT_RETRY_BACKOFFS_SEC[0]]
    assert any("PTH_AUDIT_FAILED" in c for c in env_apt.exec_calls)

    # 4. Non-42 failure (e.g. pip hash mismatch rc=1) NEVER triggers apt-get even when allow_apt_venv=True!
    class _PipHashErrEnv:
        default_user = "sandbox-agent"

        def __init__(self):
            self.exec_calls: list[str] = []

        async def upload_file(self, src: Path, dst: str):
            return None

        async def exec(self, command: str, cwd=None, env=None, timeout_sec=None, user=None):
            self.exec_calls.append(command)
            if "CAP_BYO_NO_VENV_TOOL" in command:
                return ExecResult(stdout="", stderr="THESE PACKAGES DO NOT MATCH THE HASHES", return_code=1)
            return ExecResult(stdout="ok", stderr="", return_code=0)

    env_hash = _PipHashErrEnv()
    with pytest.raises(RuntimeError, match="BYO setup requirements install failed"):
        asyncio.run(agent_optin.install(env_hash))
    assert not any("apt-get" in c for c in env_hash.exec_calls)


def test_harbor_job_refuses_command_allow_apt_venv_on_gated_or_airgapped_runs(tmp_path: Path):
    base_argv = [
        "--agent", "command",
        "--model", "anthropic/c.cap_gateway.coding_opus",
        "--command-argv-json", '["/opt/cap-byo-venv/bin/python", "-I", "/etc/cap-byo-agent/config/run.py"]',
        "--command-allow-apt-venv",
        "--trial-client-id", "cid",
        "--trial-secret", "c.s.k",
        "--code-dir", str(tmp_path),
        "--volume", str(tmp_path),
    ]
    for extra in (
        ["--command-pip-find-links", "/opt/wheels"],
        ["--results-table", "c.cap_evals.harbor_trials"],
        ["--launch-mode", "measure_first"],
        ["--launch-mode", "on_change"],
        ["--suite-role", "value"],
        ["--suite-role", "guard"],
    ):
        with pytest.raises(SystemExit) as exc:
            harbor_job.main([*base_argv, *extra])
        assert exc.value.code == 2


def test_arm_config_deterministic_across_run_ids_for_identical_byo_inputs(tmp_path: Path):
    from cap_harbor import arms as arms_

    dev_settings = tmp_path / "dev-settings"
    dev_settings.mkdir()
    (dev_settings / "50-cap-gateway.json").write_text('{"apiKeyHelper": "echo tok"}\n', encoding="utf-8")
    dropins = tmp_path / "dropins"
    dropins.mkdir()
    (dropins / "57-extra.json").write_text('{"env": {"A": "1"}}\n', encoding="utf-8")
    byo_cfg = tmp_path / "byo-cfg"
    byo_cfg.mkdir()
    (byo_cfg / "driver.py").write_text("print('v1')\n", encoding="utf-8")
    lock = tmp_path / "reqs.lock"
    lock.write_text(f"demo==1.0.0 --hash=sha256:{'b' * 64}\n", encoding="utf-8")

    def build_cfg(run_id: str, *, allow_apt: bool = False) -> tuple[dict, str]:
        a = SimpleNamespace(
            agent="command",
            agent_version="",
            claude_settings=[],
            claude_dropins_dir=str(dropins),
            developer_settings=str(dev_settings),
            policy_tier="",
            policy_tier_kwarg=[],
            agent_kwarg=[],
            mcp_cassettes_dir="",
            command_argv_json='["/opt/cap-byo-venv/bin/python", "-I", "/etc/cap-byo-agent/config/driver.py"]',
            command_setup_requirements=str(lock),
            command_pip_find_links="",
            command_allow_apt_venv=allow_apt,
            command_config_dir=str(byo_cfg),
            command_env_allowlist=["FOO=bar"],
            suite="suites/smoke.yaml",
            dataset="",
            include=[],
            task_path="",
            task="",
            attempts=1,
            n_concurrent=1,
            image_schema="",
        )
        arm = SimpleNamespace(name="byo", run_id=run_id, model="anthropic/c.cap_gateway.coding_opus", variant="arm:byo")
        plan = harbor_job.plan_arm(
            a, arm, mcp=[], skill_dirs=[], with_tier=False, host="https://ws.example", token_command="echo tok", n_arms=1
        )
        cfg = harbor_job.arm_config(a, plan, results.digest)
        return cfg, arms_.digest(cfg)

    r1 = f"job-byo-det-a-{tmp_path.name}"
    r2 = f"job-byo-det-b-{tmp_path.name}"
    r3 = f"job-byo-det-c-{tmp_path.name}"
    try:
        cfg1, d1 = build_cfg(r1)
        cfg2, d2 = build_cfg(r2)
        assert cfg1 == cfg2
        assert d1 == d2
        serialized = json.dumps(cfg1)
        assert "/tmp/harbor-jobs/" not in serialized
        assert r1 not in serialized and r2 not in serialized
        assert not any(kv.startswith(("setup_requirements_file=", "config_dir=")) for kv in cfg1["agent_kwargs"])
        assert cfg1["byo_requirements"] and cfg1["byo_config"] and cfg1["claude_dropins"]
        assert "byo_allow_apt_venv" not in cfg1

        # Opt-in allow_apt_venv MUST be recorded in arm_config and change the digest!
        cfg3, d3 = build_cfg(r3, allow_apt=True)
        assert cfg3["byo_allow_apt_venv"] is True
        assert d3 != d1
    finally:
        for rid in (r1, r2, r3):
            harbor_job.shutil.rmtree(Path("/tmp/harbor-jobs") / rid, ignore_errors=True)
