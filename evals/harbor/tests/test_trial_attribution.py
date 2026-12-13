"""Tests for P3-0: per-trial AI Gateway request_tags attribution and unambiguous tag-first usage joins."""

from __future__ import annotations

import asyncio
import json
import sys
import tomllib
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from harbor.models.task.config import EnvironmentConfig
import harbor_job
from cap_harbor.databricks_sandbox import (
    DatabricksSandboxEnvironment,
    DatabricksSandboxOptions,
    codex_managed_config_with_attribution,
)
from cap_harbor.results import (
    DEFAULT_CLAUDE_CUSTOM_HEADERS,
    TRIAL_ATTRIBUTION_HEADER,
    build_trial_attribution_header,
    build_trial_attribution_tags,
    join_gateway_usage_rows,
)


def test_build_trial_attribution_tags_and_header_preserves_base_headers():
    tags = build_trial_attribution_tags("my-task__abc1234", run_id="job-999", arm="candidate")
    assert tags == {
        "cap.arm": "candidate",
        "cap.run_id": "job-999",
        "cap.trial_id": "my-task__abc1234",
    }

    base = "x-databricks-use-coding-agent-mode: true\nx-custom-org: acme"
    hdr = build_trial_attribution_header(base, trial_name="my-task__abc1234", run_id="job-999", arm="candidate")
    lines = hdr.splitlines()
    assert lines[0] == "x-databricks-use-coding-agent-mode: true"
    assert lines[1] == "x-custom-org: acme"
    assert lines[2].startswith(f"{TRIAL_ATTRIBUTION_HEADER}: ")
    assert json.loads(lines[2].split(": ", 1)[1]) == tags

    # Idempotent: replacing an existing Databricks-Ai-Gateway-Request-Tags line never duplicates it.
    hdr2 = build_trial_attribution_header(hdr, trial_name="other__xyz9876", run_id="job-1000", arm="current")
    assert hdr2.count(TRIAL_ATTRIBUTION_HEADER) == 1
    assert json.loads(hdr2.splitlines()[-1].split(": ", 1)[1]) == {
        "cap.arm": "current",
        "cap.run_id": "job-1000",
        "cap.trial_id": "other__xyz9876",
    }


def test_build_trial_attribution_header_defaults_and_rejects_control_chars():
    hdr = build_trial_attribution_header(None, trial_name="t__1", run_id="r-1")
    assert hdr.splitlines()[0] == DEFAULT_CLAUDE_CUSTOM_HEADERS
    assert json.loads(hdr.splitlines()[1].split(": ", 1)[1]) == {
        "cap.run_id": "r-1",
        "cap.trial_id": "t__1",
    }

    for bad in ("", "   ", "bad\nheader: evil", "bad\rvalue", "bidi\u202eevil"):
        with pytest.raises(ValueError):
            build_trial_attribution_tags(bad, run_id="r-1")
        with pytest.raises(ValueError):
            build_trial_attribution_tags("ok__1", run_id=bad)


def test_install_claude_settings_writes_56_trial_attribution_preserving_50_gateway(tmp_path: Path, monkeypatch):
    dropin_dir = tmp_path / "dropins"
    dropin_dir.mkdir()
    (dropin_dir / "50-cap-gateway.json").write_text(
        json.dumps({"env": {"ANTHROPIC_CUSTOM_HEADERS": "x-databricks-use-coding-agent-mode: true\nx-cap-env: prod"}}),
        encoding="utf-8",
    )
    (dropin_dir / "60-cap-standard.json").write_text(
        json.dumps({"permissions": {"defaultMode": "dontAsk"}}),
        encoding="utf-8",
    )

    monkeypatch.setattr("cap_harbor.databricks_sandbox.trial_client", lambda _profile: object())
    env_dir = tmp_path / "env"
    env_dir.mkdir()
    (env_dir / "Dockerfile").write_text("FROM ubuntu:24.04\n", encoding="utf-8")
    trial_dir = tmp_path / "runs" / "my-task__abc1234"
    trial_dir.mkdir(parents=True)
    trial_paths = SimpleNamespace(trial_dir=trial_dir, agent_dir=trial_dir / "agent", verifier_dir=trial_dir / "verifier")

    env = DatabricksSandboxEnvironment(
        environment_dir=env_dir,
        environment_name="t",
        session_id="my-task__abc1234__env",
        trial_paths=trial_paths,
        task_env_config=EnvironmentConfig(),
        claude_settings_dirs=str(dropin_dir),
        trial_run_id="job-42",
        trial_arm="candidate",
    )
    uploaded: dict[str, bytes] = {}

    async def fake_upload(src: Path, dst: str) -> None:
        uploaded[dst] = Path(src).read_bytes()

    env.upload_file = fake_upload  # type: ignore[method-assign]
    env.exec = AsyncMock(return_value=SimpleNamespace(return_code=0, stdout="ok", stderr=""))  # type: ignore[method-assign]

    asyncio.run(env._install_claude_settings())

    attr_dst = "/etc/claude-code/managed-settings.d/56-trial-attribution.json"
    assert attr_dst in uploaded
    # Must sort strictly after 50-cap-gateway.json and strictly before 60-cap-standard.json.
    names = sorted(Path(k).name for k in uploaded)
    assert names == ["50-cap-gateway.json", "56-trial-attribution.json", "60-cap-standard.json"]
    doc = json.loads(uploaded[attr_dst].decode("utf-8"))
    assert isinstance(doc, dict)
    hdr_lines = doc["env"]["ANTHROPIC_CUSTOM_HEADERS"].splitlines()
    assert hdr_lines[0] == "x-databricks-use-coding-agent-mode: true"
    assert hdr_lines[1] == "x-cap-env: prod"
    assert json.loads(hdr_lines[2].split(": ", 1)[1]) == {
        "cap.arm": "candidate",
        "cap.run_id": "job-42",
        "cap.trial_id": "my-task__abc1234",
    }
    # Permissions enforcement still ran as root with 0644 on *.json.
    exec_cmd = env.exec.call_args.args[0]
    assert "chown -R root:root" in exec_cmd and "chmod 0644" in exec_cmd


def test_trial_name_falls_back_to_session_id_without_env_suffix(tmp_path: Path, monkeypatch):
    monkeypatch.setattr("cap_harbor.databricks_sandbox.trial_client", lambda _profile: object())
    env_dir = tmp_path / "env"
    env_dir.mkdir()
    (env_dir / "Dockerfile").write_text("FROM ubuntu:24.04\n", encoding="utf-8")
    env = DatabricksSandboxEnvironment(
        environment_dir=env_dir,
        environment_name="t",
        session_id="fallback-task__7777777__env",
        trial_paths=SimpleNamespace(),
        task_env_config=EnvironmentConfig(),
        trial_run_id="job-7",
        trial_arm="current",
    )
    assert env._trial_name() == "fallback-task__7777777"


def test_codex_managed_config_with_attribution_emits_valid_toml_and_passes_sandbox_install(tmp_path: Path, monkeypatch):
    base_toml = harbor_job.codex_managed_config(
        "https://example.cloud.databricks.com",
        "awk '/token/{print $3}' /run/lakebox/databrickscfg",
        mcp_servers=[],
    )
    rendered = codex_managed_config_with_attribution(
        base_toml,
        trial_name="codex-task__ab12cd3",
        run_id="job-55",
        arm="current",
    )
    parsed = tomllib.loads(rendered)
    headers = parsed["model_providers"]["cap_gateway"]["http_headers"]
    assert json.loads(headers[TRIAL_ATTRIBUTION_HEADER]) == {
        "cap.arm": "current",
        "cap.run_id": "job-55",
        "cap.trial_id": "codex-task__ab12cd3",
    }
    # Updating an already-attributed file stays valid TOML and replaces cleanly.
    rendered2 = codex_managed_config_with_attribution(
        rendered,
        trial_name="codex-task__zz99yy8",
        run_id="job-56",
        arm="candidate",
    )
    parsed2 = tomllib.loads(rendered2)
    assert json.loads(parsed2["model_providers"]["cap_gateway"]["http_headers"][TRIAL_ATTRIBUTION_HEADER]) == {
        "cap.arm": "candidate",
        "cap.run_id": "job-56",
        "cap.trial_id": "codex-task__zz99yy8",
    }

    # Verify _install_codex_settings uploads valid attributed TOML to /etc/codex/managed_config.toml.
    managed_src = tmp_path / "managed_config.toml"
    managed_src.write_text(base_toml, encoding="utf-8")
    catalog_src = tmp_path / "model-catalog.json"
    catalog_src.write_text(json.dumps({"models": []}), encoding="utf-8")

    monkeypatch.setattr("cap_harbor.databricks_sandbox.trial_client", lambda _profile: object())
    env_dir = tmp_path / "env"
    env_dir.mkdir()
    (env_dir / "Dockerfile").write_text("FROM ubuntu:24.04\n", encoding="utf-8")
    trial_dir = tmp_path / "runs" / "codex-task__ab12cd3"
    trial_dir.mkdir(parents=True)
    env = DatabricksSandboxEnvironment(
        environment_dir=env_dir,
        environment_name="t",
        session_id="codex-task__ab12cd3__env",
        trial_paths=SimpleNamespace(trial_dir=trial_dir),
        task_env_config=EnvironmentConfig(),
        codex_managed_config=str(managed_src),
        codex_model_catalog=str(catalog_src),
        trial_run_id="job-55",
        trial_arm="current",
    )
    uploaded: dict[str, bytes] = {}

    async def fake_upload(src: Path, dst: str) -> None:
        uploaded[dst] = Path(src).read_bytes()

    env.upload_file = fake_upload  # type: ignore[method-assign]
    env.exec = AsyncMock(return_value=SimpleNamespace(return_code=0, stdout="ok", stderr=""))  # type: ignore[method-assign]

    asyncio.run(env._install_codex_settings())
    parsed_uploaded = tomllib.loads(uploaded["/etc/codex/managed_config.toml"].decode("utf-8"))
    assert json.loads(
        parsed_uploaded["model_providers"]["cap_gateway"]["http_headers"][TRIAL_ATTRIBUTION_HEADER]
    ) == {
        "cap.arm": "current",
        "cap.run_id": "job-55",
        "cap.trial_id": "codex-task__ab12cd3",
    }


def test_join_gateway_usage_collision_and_subprocess_and_legacy_fallback():
    """Owner Condition 1: colliding trial_name across two runs never double-attributes; mismatched run_id matches neither;
    background subprocess (different session_id, same (cap.run_id, cap.trial_id)) attributes cleanly; untagged legacy trials fall back."""
    trials = [
        {"trial_id": "runA/task__collide", "run_id": "runA", "trial_name": "task__collide", "session_ids": ["sess-shared"]},
        {"trial_id": "runB/task__collide", "run_id": "runB", "trial_name": "task__collide", "session_ids": ["sess-shared"]},
        {"trial_id": "legacy/task__old", "run_id": "runOld", "trial_name": "task__old", "session_ids": ["sess-legacy"]},
    ]
    gateway_rows = [
        # Run A lead call + background Haiku subprocess (different client_session_id!)
        {
            "request_id": "req-a-opus",
            "service_name": "coding_opus",
            "client_session_id": "sess-shared",
            "request_tags": {"cap.run_id": "runA", "cap.trial_id": "task__collide", "cap.arm": "current"},
        },
        {
            "request_id": "req-a-haiku-subproc",
            "service_name": "coding_fast",
            "client_session_id": "sess-bg-haiku",
            "request_tags": {"cap.run_id": "runA", "cap.trial_id": "task__collide", "cap.arm": "current"},
        },
        # Run B call with colliding trial_name AND same client_session_id -> must go ONLY to Run B!
        {
            "request_id": "req-b-opus",
            "service_name": "coding_opus",
            "client_session_id": "sess-shared",
            "request_tags": {"cap.run_id": "runB", "cap.trial_id": "task__collide", "cap.arm": "candidate"},
        },
        # Tagged row for a THIRD run (runC) with colliding trial_name + sess-shared -> must match NEITHER Run A nor Run B!
        {
            "request_id": "req-c-orphan",
            "service_name": "coding_opus",
            "client_session_id": "sess-shared",
            "request_tags": {"cap.run_id": "runC", "cap.trial_id": "task__collide", "cap.arm": "other"},
        },
        # Legacy untagged row -> must match ONLY legacy/task__old via client_session_id fallback.
        {
            "request_id": "req-legacy",
            "service_name": "coding_default",
            "client_session_id": "sess-legacy",
            "request_tags": None,
        },
    ]

    joined = join_gateway_usage_rows(trials, gateway_rows)
    assert [r["request_id"] for r in joined["runA/task__collide"]] == ["req-a-opus", "req-a-haiku-subproc"]
    assert [r["request_id"] for r in joined["runB/task__collide"]] == ["req-b-opus"]
    assert [r["request_id"] for r in joined["legacy/task__old"]] == ["req-legacy"]


def test_join_gateway_usage_tagged_orphan_never_leaks_to_untagged_trial_with_same_session():
    """Even if a trial had zero tag matches, a gateway row carrying (cap.run_id, cap.trial_id) for another run never falls back to it."""
    trials = [
        {"trial_id": "runX/task__1", "run_id": "runX", "trial_name": "task__1", "session_ids": ["sess-1"]},
    ]
    gateway_rows = [
        {
            "request_id": "req-other-run",
            "client_session_id": "sess-1",
            "request_tags": {"cap.run_id": "runY", "cap.trial_id": "task__1"},
        }
    ]
    joined = join_gateway_usage_rows(trials, gateway_rows)
    assert joined["runX/task__1"] == []


def test_options_and_plan_arm_pass_trial_run_id_and_trial_arm(tmp_path: Path):
    opts = DatabricksSandboxOptions(trial_run_id="job-123", trial_arm="candidate")
    assert opts.trial_run_id == "job-123"
    assert opts.trial_arm == "candidate"

    dev_settings = tmp_path / "dev-settings"
    dev_settings.mkdir()
    (dev_settings / "50-cap-gateway.json").write_text(
        json.dumps(
            {
                "apiKeyHelper": "echo tok",
                "env": {"ANTHROPIC_CUSTOM_HEADERS": "x-databricks-use-coding-agent-mode: true"},
            }
        ),
        encoding="utf-8",
    )
    a = SimpleNamespace(
        agent="claude-code",
        agent_version="2.1.123",
        claude_settings=[],
        agent_kwarg=[],
        policy_tier_kwarg=[],
        policy_tier="",
        developer_settings=str(dev_settings),
        mcp_cassettes_dir="",
        suite="evals/kit-tests/suite.yaml",
        dataset="",
        include=[],
        task_path="",
        task="",
        attempts=1,
        n_concurrent=1,
        image_schema="",
    )
    run_id = f"job-123-candidate-{tmp_path.name}"
    arm = SimpleNamespace(name="candidate", run_id=run_id, model="databricks/coding_opus", variant="v1")
    try:
        plan = harbor_job.plan_arm(
            a,
            arm,
            mcp=[],
            skill_dirs=[],
            with_tier=False,
            host="https://example.cloud.databricks.com",
            token_command="echo tok",
            n_arms=1,
        )
        assert f"trial_run_id={run_id}" in plan.cmd
        assert "trial_arm=candidate" in plan.cmd
    finally:
        harbor_job.shutil.rmtree(Path("/tmp/harbor-jobs") / run_id, ignore_errors=True)
