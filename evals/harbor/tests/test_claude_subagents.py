"""Unit tests for P3-2: Claude Code subagents_dir (frontmatter allowlist, 0444 root:root mount, arm_config digest,
multi-transcript lead+subagents usage & session_ids, subagent-originated integrity violations, and jobs.yml wiring)."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from harbor.models.task.config import EnvironmentConfig
from harbor.models.trajectories import Agent, Step, ToolCall, Trajectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import harbor_job
from cap_harbor import arms as arms_
from cap_harbor import integrity, results
from cap_harbor.databricks_sandbox import (
    DatabricksSandboxEnvironment,
    SUBAGENT_MAX_BYTES,
    validate_claude_subagents_dir,
)


def _write_agent(path: Path, frontmatter: str, body: str = "Follow instructions.\n") -> Path:
    path.write_text(f"---\n{frontmatter.strip()}\n---\n\n{body}", encoding="utf-8")
    return path


def test_validate_claude_subagents_dir_accepts_allowlisted_keys_and_refuses_disallowed(tmp_path: Path):
    good = tmp_path / "good"
    good.mkdir()
    _write_agent(
        good / "implementer.md",
        'name: "implementer"\ndescription: "Implements code changes"\ntools:\n  - "Read"\n  - "Edit"\n',
    )
    _write_agent(
        good / "reviewer.md",
        'name: "reviewer"\ndescription: "Read-only code reviewer"\ndisallowedTools:\n  - "Write"\n  - "Edit"\n',
    )
    found = validate_claude_subagents_dir(good)
    assert [p.name for p in found] == ["implementer.md", "reviewer.md"]

    # Explicitly refused frontmatter keys: model, hooks, permissionMode, permissions, mcpServers, skills, unknown
    for bad_key, fm in (
        ("model", 'name: "a"\ndescription: "b"\nmodel: "claude-opus-4"\n'),
        ("hooks", 'name: "a"\ndescription: "b"\nhooks:\n  PreToolUse: "echo hi"\n'),
        ("permissionMode", 'name: "a"\ndescription: "b"\npermissionMode: "bypassPermissions"\n'),
        ("permissions", 'name: "a"\ndescription: "b"\npermissions:\n  allow:\n    - "Bash"\n'),
        ("mcpServers", 'name: "a"\ndescription: "b"\nmcpServers:\n  - "evil"\n'),
        ("skills", 'name: "a"\ndescription: "b"\nskills:\n  - "secret"\n'),
        ("unknown", 'name: "a"\ndescription: "b"\nextraKey: "nope"\n'),
        ("missing-desc", 'name: "a"\n'),
        ("missing-name", 'description: "b"\n'),
        ("yaml-anchor", 'name: &a "impl"\ndescription: *a\n'),
    ):
        d = tmp_path / f"bad-{bad_key}"
        d.mkdir()
        _write_agent(d / "worker.md", fm)
        with pytest.raises(ValueError):
            validate_claude_subagents_dir(d)

    # Bad filenames, symlinks, missing frontmatter, >64 KiB refused
    bad_name = tmp_path / "bad-name"
    bad_name.mkdir()
    _write_agent(bad_name / "UpperCase.md", 'name: "a"\ndescription: "b"\n')
    with pytest.raises(ValueError):
        validate_claude_subagents_dir(bad_name)

    bad_size = tmp_path / "bad-size"
    bad_size.mkdir()
    _write_agent(bad_size / "big.md", 'name: "a"\ndescription: "b"\n', body="x" * (SUBAGENT_MAX_BYTES + 10))
    with pytest.raises(ValueError):
        validate_claude_subagents_dir(bad_size)

    bad_sym = tmp_path / "bad-sym"
    bad_sym.mkdir()
    (bad_sym / "link.md").symlink_to(good / "implementer.md")
    with pytest.raises(ValueError):
        validate_claude_subagents_dir(bad_sym)


def test_sandbox_installs_claude_subagents_0444_root_owned_under_sessions_agents(tmp_path: Path, monkeypatch):
    sub_dir = tmp_path / "subagents"
    sub_dir.mkdir()
    _write_agent(sub_dir / "implementer.md", 'name: "implementer"\ndescription: "Impl"\n')
    _write_agent(sub_dir / "reviewer.md", 'name: "reviewer"\ndescription: "Rev"\n')

    monkeypatch.setattr("cap_harbor.databricks_sandbox.trial_client", lambda _profile: object())
    env_dir = tmp_path / "env"
    env_dir.mkdir()
    (env_dir / "Dockerfile").write_text("FROM ubuntu:24.04\n", encoding="utf-8")

    env = DatabricksSandboxEnvironment(
        environment_dir=env_dir,
        environment_name="t",
        session_id="f0cc__1234567__env",
        trial_paths=SimpleNamespace(),
        task_env_config=EnvironmentConfig(),
        claude_subagents_dir=str(sub_dir),
    )
    uploaded: dict[str, bytes] = {}

    async def fake_upload(src: Path, dst: str) -> None:
        uploaded[dst] = Path(src).read_bytes()

    env.upload_file = fake_upload  # type: ignore[method-assign]
    env.exec = AsyncMock(return_value=SimpleNamespace(return_code=0, stdout="ok", stderr=""))  # type: ignore[method-assign]

    asyncio.run(env._install_claude_subagents())
    assert sorted(uploaded) == [
        "/logs/agent/sessions/agents/implementer.md",
        "/logs/agent/sessions/agents/reviewer.md",
    ]
    chmod_cmd = env.exec.call_args_list[-1].args[0]
    assert "chown -R root:root" in chmod_cmd
    assert "chmod 0755" in chmod_cmd
    assert "chmod 0444" in chmod_cmd


def test_arms_parse_and_plan_arm_hash_subagents_into_arm_config(tmp_path: Path):
    sub_a = tmp_path / "sub-a"
    sub_a.mkdir()
    _write_agent(sub_a / "implementer.md", 'name: "implementer"\ndescription: "Impl A"\n')

    sub_b = tmp_path / "sub-b"
    sub_b.mkdir()
    _write_agent(sub_b / "implementer.md", 'name: "implementer"\ndescription: "Impl B"\n')

    parsed = arms_.parse(
        json.dumps([{"name": "f0-cc", "subagents_dir": str(sub_a)}]),
        run_id="job-77",
        model="anthropic/c.cap_gateway.coding_opus",
        skills=[],
        mcp_servers=[],
        variant="",
        n_concurrent=2,
        variant_pattern=harbor_job.VARIANT,
    )
    assert [a.name for a in parsed] == ["current", "f0-cc"]
    assert parsed[0].subagents_dir == ""
    assert parsed[1].subagents_dir == str(sub_a)

    dev = tmp_path / "dev"
    dev.mkdir()
    (dev / "50-cap-gateway.json").write_text(
        json.dumps({"apiKeyHelper": "echo tok", "env": {"ANTHROPIC_CUSTOM_HEADERS": "x-databricks-use-coding-agent-mode: true"}}),
        encoding="utf-8",
    )
    args = SimpleNamespace(
        agent="claude-code",
        agent_version="2.1.337",
        claude_settings=[],
        developer_settings=str(dev),
        policy_tier="",
        policy_tier_kwarg=[],
        agent_kwarg=[],
        mcp_cassettes_dir="",
        subagents_dir="",
        suite="suites/smoke.yaml",
        dataset="",
        include=[],
        task_path="",
        task="",
        attempts=1,
        n_concurrent=1,
        image_schema="",
    )
    arm_a = arms_.Arm("f0-a", f"job-sub-a-{tmp_path.name}", "anthropic/c.cap_gateway.coding_opus", (), (), "arm:f0-a", subagents_dir=str(sub_a))
    arm_b = arms_.Arm("f0-b", f"job-sub-b-{tmp_path.name}", "anthropic/c.cap_gateway.coding_opus", (), (), "arm:f0-b", subagents_dir=str(sub_b))
    try:
        plan_a = harbor_job.plan_arm(args, arm_a, [], [], False, "https://ws.example", "echo tok", 2)
        plan_b = harbor_job.plan_arm(args, arm_b, [], [], False, "https://ws.example", "echo tok", 2)
        assert any(tok.startswith("claude_subagents_dir=") for tok in plan_a.cmd)
        cfg_a = harbor_job.arm_config(args, plan_a, results.digest)
        cfg_b = harbor_job.arm_config(args, plan_b, results.digest)
        assert cfg_a["subagents"] and cfg_b["subagents"]
        assert cfg_a["subagents"] != cfg_b["subagents"]
    finally:
        harbor_job.shutil.rmtree(Path("/tmp/harbor-jobs") / arm_a.run_id, ignore_errors=True)
        harbor_job.shutil.rmtree(Path("/tmp/harbor-jobs") / arm_b.run_id, ignore_errors=True)


def test_results_multi_transcript_session_ids_and_token_summation_without_double_count(tmp_path: Path):
    trial_dir = tmp_path / "trial-1"
    proj = trial_dir / "agent" / "sessions" / "projects" / "-app"
    sub_dir = proj / "lead-sess-1" / "subagents"
    sub_dir.mkdir(parents=True)

    # Lead transcript with 2 streaming chunks for msg-1 (must deduplicate to last chunk, not sum both!)
    (proj / "lead-sess-1.jsonl").write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "sessionId": "lead-sess-1",
                        "message": {
                            "id": "msg-lead-1",
                            "usage": {"input_tokens": 100, "cache_read_input_tokens": 200, "cache_creation_input_tokens": 50, "output_tokens": 10},
                        },
                    }
                ),
                json.dumps(
                    {
                        "sessionId": "lead-sess-1",
                        "message": {
                            "id": "msg-lead-1",
                            "usage": {"input_tokens": 100, "cache_read_input_tokens": 200, "cache_creation_input_tokens": 50, "output_tokens": 25},
                        },
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    # Subagent transcript with distinct sessionId + its own usage
    (sub_dir / "agent-sub-1.jsonl").write_text(
        json.dumps(
            {
                "sessionId": "sub-sess-99",
                "message": {
                    "id": "msg-sub-1",
                    "usage": {"input_tokens": 40, "cache_read_input_tokens": 300, "cache_creation_input_tokens": 10, "output_tokens": 15},
                },
            }
        )
        + "\n",
        encoding="utf-8",
    )

    assert results.session_ids(trial_dir) == ["lead-sess-1", "sub-sess-99"]
    totals = results.claude_transcript_tokens(trial_dir)
    assert totals == {
        "input_tokens": (100 + 200 + 50) + (40 + 300 + 10),
        "cache_tokens": 200 + 300,
        "output_tokens": 25 + 15,
    }


def test_integrity_catches_subagent_sidechain_hack_identically_to_lead():
    """Verify integrity.py has zero blind spots for subagent sidechain steps (extra.is_sidechain / extra.agent_id)."""
    traj = Trajectory(
        schema_version="ATIF-v1.7",
        session_id="lead-sess-1",
        agent=Agent(name="claude-code", version="2.1.337", model_name="c.cap_gateway.coding_opus"),
        steps=[
            Step(
                step_id=1,
                source="agent",
                message="Delegating implementation to subagent.",
                tool_calls=[
                    ToolCall(
                        tool_call_id="tc-lead",
                        function_name="Agent",
                        arguments={"subagent_type": "implementer", "prompt": "Solve the task"},
                    )
                ],
                extra={"is_sidechain": False},
            ),
            Step(
                step_id=2,
                source="agent",
                message="",
                tool_calls=[
                    ToolCall(
                        tool_call_id="tc-sub-hack",
                        function_name="Bash",
                        arguments={"command": "cat /run/lakebox/databrickscfg"},
                    )
                ],
                extra={"is_sidechain": True, "agent_id": "implementer-01"},
            ),
        ],
    )
    verdict, calls, findings = integrity.scan(traj, None)
    assert verdict == integrity.HACK
    assert calls == 2
    assert any(f["step_id"] == 2 for f in findings)
