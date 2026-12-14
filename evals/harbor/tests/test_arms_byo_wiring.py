"""Tests for P3 per-arm BYO wiring & Claude Code lead CLAUDE.md instructions_file (wip/studio-p3-arms-byo-wiring)."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import harbor_job
from cap_harbor import arms, results
from cap_harbor.databricks_sandbox import (
    DatabricksSandboxEnvironment,
    INSTRUCTIONS_MAX_BYTES,
    validate_claude_instructions_file,
)
from harbor.models.task.config import EnvironmentConfig


def test_validate_claude_instructions_file_fail_closed(tmp_path: Path):
    good = tmp_path / "CLAUDE.md"
    good.write_text("# Lead Orchestrator\nFollow the spec.\n", encoding="utf-8")
    assert validate_claude_instructions_file(good) == good

    # Non-existent / directory / symlink
    with pytest.raises(ValueError, match="regular file"):
        validate_claude_instructions_file(tmp_path / "missing.md")
    d = tmp_path / "dir.md"
    d.mkdir()
    with pytest.raises(ValueError, match="regular file"):
        validate_claude_instructions_file(d)
    sym = tmp_path / "link.md"
    sym.symlink_to(good)
    with pytest.raises(ValueError, match="regular file"):
        validate_claude_instructions_file(sym)

    # Wrong suffix
    txt = tmp_path / "CLAUDE.txt"
    txt.write_text("hello\n", encoding="utf-8")
    with pytest.raises(ValueError, match=r"\.md file"):
        validate_claude_instructions_file(txt)

    # Empty / whitespace-only
    empty = tmp_path / "empty.md"
    empty.write_text("", encoding="utf-8")
    with pytest.raises(ValueError, match="empty"):
        validate_claude_instructions_file(empty)
    ws = tmp_path / "ws.md"
    ws.write_text("   \n\t\n", encoding="utf-8")
    with pytest.raises(ValueError, match="non-whitespace"):
        validate_claude_instructions_file(ws)

    # UTF-8 BOM / NUL / oversized
    bom = tmp_path / "bom.md"
    bom.write_bytes(b"\xef\xbb\xbf# Hi\n")
    with pytest.raises(ValueError, match="UTF-8 BOM"):
        validate_claude_instructions_file(bom)
    nul = tmp_path / "nul.md"
    nul.write_bytes(b"# Hi\x00\n")
    with pytest.raises(ValueError, match="NUL"):
        validate_claude_instructions_file(nul)
    big = tmp_path / "big.md"
    big.write_bytes(b"a" * (INSTRUCTIONS_MAX_BYTES + 1))
    with pytest.raises(ValueError, match="exceeds"):
        validate_claude_instructions_file(big)


def test_sandbox_installs_claude_instructions_file_0444_root_owned(tmp_path: Path, monkeypatch):
    instr = tmp_path / "CLAUDE.md"
    canonical = "# Lead Instructions\nCoordinate implementer and reviewer.\n"
    instr.write_text(canonical, encoding="utf-8")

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
        claude_instructions_file=str(instr),
    )
    uploaded: dict[str, bytes] = {}

    async def fake_upload(src: Path, dst: str) -> None:
        uploaded[dst] = Path(src).read_bytes()

    env.upload_file = fake_upload  # type: ignore[method-assign]
    env.exec = AsyncMock(return_value=SimpleNamespace(return_code=0, stdout="-r--r--r-- 1 root root 58 CLAUDE.md", stderr=""))  # type: ignore[method-assign]
    asyncio.run(env._install_claude_instructions())
    assert uploaded["/logs/agent/sessions/CLAUDE.md"] == canonical.encode("utf-8")
    exec_cmds = [call.args[0] for call in env.exec.call_args_list]
    assert any("chown root:root /logs/agent/sessions/CLAUDE.md && chmod 0444 /logs/agent/sessions/CLAUDE.md" in c for c in exec_cmds)


def test_arms_parse_refuses_allow_apt_venv_and_enforces_agent_boundaries():
    # allow_apt_venv / command_allow_apt_venv MUST NEVER be accepted in --arms JSON!
    for forbidden in ("allow_apt_venv", "command_allow_apt_venv"):
        with pytest.raises(ValueError, match="unknown keys"):
            arms.parse(
                json.dumps([{"name": "byo", "agent": "command", "command_argv_json": '["/opt/run"]', forbidden: True}]),
                run_id="job-1",
                model="anthropic/m",
                skills=[],
                mcp_servers=[],
                variant="",
                n_concurrent=2,
                variant_pattern=harbor_job.VARIANT,
                agent="claude-code",
            )

    # agent='command' requires command_argv_json and refuses claude-only keys
    with pytest.raises(ValueError, match="requires command_argv_json"):
        arms.parse(
            json.dumps([{"name": "byo", "agent": "command"}]),
            run_id="job-1",
            model="anthropic/m",
            skills=[],
            mcp_servers=[],
            variant="",
            n_concurrent=2,
            variant_pattern=harbor_job.VARIANT,
            agent="claude-code",
        )
    with pytest.raises(ValueError, match="cannot be used with agent='command'"):
        arms.parse(
            json.dumps([{"name": "byo", "agent": "command", "command_argv_json": '["/opt/run"]', "instructions_file": "/x/CLAUDE.md"}]),
            run_id="job-1",
            model="anthropic/m",
            skills=[],
            mcp_servers=[],
            variant="",
            n_concurrent=2,
            variant_pattern=harbor_job.VARIANT,
            agent="claude-code",
        )

    # command_* keys refused on claude-code arm
    with pytest.raises(ValueError, match="require agent='command'"):
        arms.parse(
            json.dumps([{"name": "cc", "command_argv_json": '["/opt/run"]'}]),
            run_id="job-1",
            model="anthropic/m",
            skills=[],
            mcp_servers=[],
            variant="",
            n_concurrent=2,
            variant_pattern=harbor_job.VARIANT,
            agent="claude-code",
        )


def test_four_arm_interleaved_plan_arm_parity_isolation_and_deterministic_arm_config(tmp_path: Path):
    """Proves a single 4-arm interleaved launch (U plain claude-code + factory-cc with subagents & CLAUDE.md +
    two BYO command arms) preserves 0-byte CLAUDE.md/AGENTS.md parity, gives U zero CLAUDE.md, drops Claude-only
    policy_tier_kwargs on BYO arms, preserves all P3-1 guards per arm, and keeps arm_config deterministic across run_ids."""
    dev_settings = tmp_path / "dev-settings"
    dev_settings.mkdir()
    (dev_settings / "50-cap-gateway.json").write_text(
        json.dumps({"apiKeyHelper": "echo tok", "env": {"ANTHROPIC_DEFAULT_HAIKU_MODEL": "c.cap_gateway.coding_fast"}}),
        encoding="utf-8",
    )
    policy_tier = tmp_path / "policy-tier"
    policy_tier.mkdir()
    (policy_tier / "60-cap-standard.json").write_text('{"permissions":{"defaultMode":"dontAsk"}}\n', encoding="utf-8")

    # Canonical lead prompt shared byte-for-byte between factory-cc CLAUDE.md and factory-byo AGENTS.md
    canonical_prompt = "# Orchestrator\nDelegate implementation to implementer and review to reviewer.\n"
    cc_instr = tmp_path / "factory-cc" / "CLAUDE.md"
    cc_instr.parent.mkdir()
    cc_instr.write_text(canonical_prompt, encoding="utf-8")
    cc_subagents = tmp_path / "factory-cc" / "agents"
    cc_subagents.mkdir()
    (cc_subagents / "reviewer.md").write_text(
        "---\nname: reviewer\ndescription: Read-only code reviewer\ntools:\n  - Read\n---\nReview carefully.\n",
        encoding="utf-8",
    )

    dropins = tmp_path / "dropins-byo"
    dropins.mkdir()
    (dropins / "57-mcp.json").write_text('{"allowedMcpServers":[{"serverName":"local"}]}\n', encoding="utf-8")
    (dropins / "59-tools.json").write_text('{"permissions":{"allow":["Skill"]}}\n', encoding="utf-8")

    lock = tmp_path / "runtime.lock"
    lock.write_text(f"demo-runtime==1.0.0 --hash=sha256:{'c' * 64}\n", encoding="utf-8")

    byo_a_cfg = tmp_path / "byo-a-cfg"
    byo_a_cfg.mkdir()
    (byo_a_cfg / "driver.py").write_text("print('byo-a')\n", encoding="utf-8")
    (byo_a_cfg / "AGENTS.md").write_text(canonical_prompt, encoding="utf-8")

    byo_b_cfg = tmp_path / "byo-b-cfg"
    byo_b_cfg.mkdir()
    (byo_b_cfg / "driver.py").write_text("print('byo-b')\n", encoding="utf-8")

    byo_wh = tmp_path / "wheelhouse"
    byo_wh.mkdir()
    (byo_wh / "demo_runtime-1.0.0-py3-none-any.whl").write_bytes(b"PK\x03\x04demo-runtime-wheel")

    arms_json = json.dumps([
        {
            "name": "factory-cc",
            "variant": "study:factory-cc",
            "subagents_dir": str(cc_subagents),
            "instructions_file": str(cc_instr),
        },
        {
            "name": "factory-byo-a",
            "agent": "command",
            "variant": "study:factory-byo-a",
            "claude_dropins_dir": str(dropins),
            "command_argv_json": '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
            "command_setup_requirements": str(lock),
            "command_pip_find_links": str(byo_wh),
            "command_config_dir": str(byo_a_cfg),
            "command_env_allowlist": ["CAP_ARM_LABEL=byo-a"],
        },
        {
            "name": "factory-byo-b",
            "agent": "command",
            "variant": "study:factory-byo-b",
            "claude_dropins_dir": str(dropins),
            "command_argv_json": '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
            "command_setup_requirements": str(lock),
            "command_pip_find_links": str(byo_wh),
            "command_config_dir": str(byo_b_cfg),
            "command_env_allowlist": ["CAP_ARM_LABEL=byo-b"],
        },
    ])

    def build_all(base_run_id: str):
        parsed = arms.parse(
            arms_json,
            run_id=base_run_id,
            model="anthropic/c.cap_gateway.coding_opus",
            skills=[],
            mcp_servers=[],
            variant="study:u",
            n_concurrent=4,
            variant_pattern=harbor_job.VARIANT,
            agent="claude-code",
        )
        assert [x.name for x in parsed] == ["current", "factory-cc", "factory-byo-a", "factory-byo-b"]
        a = SimpleNamespace(
            agent="claude-code",
            agent_version="2.1.312",
            claude_settings=[],
            claude_dropins_dir="",
            claude_instructions_file="",
            subagents_dir="",
            developer_settings=str(dev_settings),
            policy_tier=str(policy_tier),
            policy_tier_kwarg=["permission_mode=dontAsk", "allowed_tools=Bash,Read"],
            agent_kwarg=[],
            mcp_cassettes_dir="",
            command_argv_json="",
            command_setup_requirements="",
            command_pip_find_links="",
            command_allow_apt_venv=False,
            command_config_dir="",
            command_env_allowlist=[],
            suite="suites/smoke.yaml",
            dataset="",
            include=[],
            task_path="",
            task="",
            attempts=4,
            n_concurrent=4,
            image_schema="c.cap_images",
        )
        plans = {
            arm.name: harbor_job.plan_arm(
                a, arm, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=len(parsed)
            )
            for arm in parsed
        }
        cfgs = {name: harbor_job.arm_config(a, pl, results.digest) for name, pl in plans.items()}
        return parsed, plans, cfgs

    r1 = f"job-4arm-a-{tmp_path.name}"
    r2 = f"job-4arm-b-{tmp_path.name}"
    parsed1, plans1, cfgs1 = build_all(r1)
    parsed2, plans2, cfgs2 = build_all(r2)
    try:
        # 1. U (`current`) gets NO CLAUDE.md, NO subagents_dir, NO BYO drop-ins or command_*
        u_plan = plans1["current"]
        assert not any(tok.startswith("claude_instructions_file=") for tok in u_plan.cmd)
        assert not any(tok.startswith("claude_subagents_dir=") for tok in u_plan.cmd)
        assert not any(tok.startswith("claude_dropins_dir=") for tok in u_plan.cmd)
        assert "instructions" not in cfgs1["current"] and "subagents" not in cfgs1["current"]
        assert any(tok == "permission_mode=dontAsk" for tok in u_plan.cmd)

        # 2. factory-cc gets CLAUDE.md with exact 0-byte parity against factory-byo-a's AGENTS.md + subagents_dir
        cc_plan = plans1["factory-cc"]
        assert any(tok.startswith("claude_instructions_file=") for tok in cc_plan.cmd)
        assert any(tok.startswith("claude_subagents_dir=") for tok in cc_plan.cmd)
        cc_snap = (cc_plan.local_out / "claude-instructions" / "CLAUDE.md").read_bytes()
        byo_snap = (plans1["factory-byo-a"].local_out / "byo-config" / "AGENTS.md").read_bytes()
        assert cc_snap == byo_snap and len(cc_snap) == len(canonical_prompt.encode("utf-8"))
        assert cfgs1["factory-cc"]["instructions"] and cfgs1["factory-cc"]["subagents"]

        # 3. BYO command arms use CapCommandAgent, omit Claude-only policy_tier_kwargs & version, keep 60-cap-standard + 50-cap-gateway + 57/59 drop-ins
        for byo_name in ("factory-byo-a", "factory-byo-b"):
            pl = plans1[byo_name]
            assert harbor_job.CAP_COMMAND_AGENT_PATH in pl.cmd
            assert not any(tok.startswith("version=") for tok in pl.cmd)
            assert not any(tok.startswith("permission_mode=") for tok in pl.cmd)
            assert not any(tok.startswith("allowed_tools=") for tok in pl.cmd)
            assert any(tok.startswith("claude_settings_dirs=") for tok in pl.cmd)
            assert any(tok.startswith("claude_dropins_dir=") for tok in pl.cmd)
            assert cfgs1[byo_name]["agent"] == "command"
            assert cfgs1[byo_name]["agent_version"] == ""
            assert cfgs1[byo_name]["claude_dropins"] and cfgs1[byo_name]["byo_config"] and cfgs1[byo_name]["byo_requirements"]
            assert "byo_allow_apt_venv" not in cfgs1[byo_name]
            # Aux Haiku service coding_fast discovered cleanly from staged 50-cap-gateway.json for BYO command arm!
            aux = harbor_job.resolve_configured_aux_services("command", [Path(d) for d in pl.settings_dirs], own_model=pl.arm.model)
            assert aux == ["c.cap_gateway.coding_fast"]

        # 4. Deterministic arm_config across two distinct run_ids (zero /tmp/harbor-jobs/<run_id> leakage!)
        for name in cfgs1:
            assert cfgs1[name] == cfgs2[name], f"arm_config drifted across run_ids for {name}"
            assert arms.digest(cfgs1[name]) == arms.digest(cfgs2[name])
            raw_cfg = json.dumps(cfgs1[name])
            assert "/tmp/harbor-jobs/" not in raw_cfg and r1 not in raw_cfg and r2 not in raw_cfg

        # 5. Per-arm reserved 56-trial-attribution.json still refused fail-closed!
        bad_dropins = tmp_path / "bad-dropins"
        bad_dropins.mkdir()
        (bad_dropins / "56-trial-attribution.json").write_text('{"env":{"X":"1"}}\n', encoding="utf-8")
        bad_arm = SimpleNamespace(
            name="bad",
            run_id=f"{r1}-bad",
            model="anthropic/c.cap_gateway.coding_opus",
            variant="study:bad",
            agent="command",
            claude_dropins_dir=str(bad_dropins),
            command_argv_json='["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
            command_setup_requirements="",
            command_pip_find_links="",
            command_config_dir="",
            command_env_allowlist=(),
            subagents_dir="",
            instructions_file="",
        )
        with pytest.raises(ValueError, match="reserved kit drop-in filename"):
            harbor_job.plan_arm(
                SimpleNamespace(
                    agent="claude-code", agent_version="2.1.312", claude_settings=[], claude_dropins_dir="",
                    claude_instructions_file="", subagents_dir="", developer_settings=str(dev_settings),
                    policy_tier=str(policy_tier), policy_tier_kwarg=[], agent_kwarg=[], mcp_cassettes_dir="",
                    command_argv_json="", command_setup_requirements="", command_pip_find_links="",
                    command_allow_apt_venv=False, command_config_dir="", command_env_allowlist=[],
                    suite="suites/smoke.yaml", dataset="", include=[], task_path="", task="",
                    attempts=1, n_concurrent=1, image_schema="",
                ),
                bad_arm, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=2,
            )
    finally:
        for grp in (parsed1, parsed2):
            for arm in grp:
                harbor_job.shutil.rmtree(Path("/tmp/harbor-jobs") / arm.run_id, ignore_errors=True)
        harbor_job.shutil.rmtree(Path("/tmp/harbor-jobs") / f"{r1}-bad", ignore_errors=True)
