"""Unit tests for PR-J3 eval hygiene fixes:
1. cap_benchmark_generate --flag={{job.parameters.*}} syntax and leading-dash argparse values.
2. gate._mcp_server_called support for Codex hyphen-to-underscore MCP server normalization.
3. harbor_job Codex model_catalog_json preserved under --variant no-policy-tier.
"""

from __future__ import annotations

import tomllib
from pathlib import Path
from types import SimpleNamespace

import yaml

import gate
import harbor_job
from cap_harbor import arms as arms_
from cap_harbor import benchmark_gen
from cap_harbor.databricks_sandbox import SANDBOX_TOKEN_COMMAND
from conftest import REPO


def test_benchmark_gen_parser_accepts_leading_dash_values():
    args = benchmark_gen.build_parser().parse_args([
        "--code-dir=/tmp/code",
        "--volume=/tmp/vol",
        "--primary-example-id=-ex-1",
        "--example-ids=-ex-1,-ex-2",
        "--gen-id=-gen-1",
        "--task-slug=-slug",
        "--model=-model",
        "--trial-secret=sec",
        "--trial-client-id=cid",
        "--developer-settings=/tmp/dev",
        "--work-type=-dash-work",
        "--suite-goal=-dash-goal",
    ])
    assert args.primary_example_id == "-ex-1"
    assert args.example_ids == "-ex-1,-ex-2"
    assert args.gen_id == "-gen-1"
    assert args.task_slug == "-slug"
    assert args.model == "-model"
    assert args.work_type == "-dash-work"
    assert args.suite_goal == "-dash-goal"


def test_cap_benchmark_generate_uses_equals_flag_syntax():
    jobs_yml = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    params = jobs_yml["resources"]["jobs"]["cap_benchmark_generate"]["tasks"][0]["python_wheel_task"]["parameters"]

    for i, item in enumerate(params):
        if isinstance(item, str) and "{{job.parameters." in item:
            assert item.startswith("--") and "=" in item, (
                f"cap_benchmark_generate parameter {item!r} at index {i} must use --flag={{{{job.parameters.*}}}} syntax"
            )
            if i > 0:
                prev = params[i - 1]
                assert not (isinstance(prev, str) and prev.startswith("--") and "=" not in prev), (
                    f"split flag pair {prev!r}, {item!r} found in cap_benchmark_generate"
                )


def test_mcp_server_called_supports_hyphen_and_underscore_without_substring_match():
    assert gate._mcp_server_called("my-server", {"mcp__my_server__ping"}) is True
    assert gate._mcp_server_called("my-server", {"mcp__my-server__ping"}) is True
    assert gate._mcp_server_called("my-server", {"mcp__my_server_extra__ping"}) is False
    assert gate._mcp_server_called("my-server", {"mcp__my_server__"}) is False
    assert gate._mcp_server_called("my_server", {"mcp__my_server__ping"}) is True


def test_codex_managed_config_sets_model_catalog_json():
    rendered = harbor_job.codex_managed_config("https://ws.example", SANDBOX_TOKEN_COMMAND, [])
    parsed = tomllib.loads(rendered)
    assert parsed["model_catalog_json"] == "/etc/codex/model-catalog.json"


def test_codex_no_policy_tier_retains_model_catalog_json_while_omitting_tier_rules(tmp_path):
    catalog = tmp_path / "model-catalog.json"
    catalog.write_text('{"models": [{"slug": "c.cap_gateway.coding_codex"}]}\n', encoding="utf-8")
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

    # 1. --variant no-policy-tier: omits codex_requirements & enables bypass_sandbox, but keeps model_catalog_json.
    run_id_notier = f"job-j3-notier-{tmp_path.name}"
    arm_notier = arms_.Arm(
        name="current",
        run_id=run_id_notier,
        model="openai/c.cap_gateway.coding_codex",
        skills=[],
        mcp_servers=[],
        variant="no-policy-tier",
    )
    local_notier = Path("/tmp/harbor-jobs") / run_id_notier
    try:
        plan_notier = harbor_job.plan_arm(args, arm_notier, [], [], False, "https://ws.example", SANDBOX_TOKEN_COMMAND, 1)
        assert "bypass_sandbox=true" in plan_notier.cmd
        assert not any(tok.startswith("codex_requirements=") for tok in plan_notier.cmd)
        assert any(tok.startswith("codex_model_catalog=") for tok in plan_notier.cmd)
        managed_toml = tomllib.loads((local_notier / "codex-settings" / "managed_config.toml").read_text(encoding="utf-8"))
        assert managed_toml["model_catalog_json"] == "/etc/codex/model-catalog.json"
        assert not (local_notier / "codex-policy-tier" / "requirements.toml").exists()
    finally:
        harbor_job.shutil.rmtree(local_notier, ignore_errors=True)

    # 2. Default variant (with_tier=True): behavior unchanged (codex_requirements present, bypass_sandbox absent).
    run_id_tier = f"job-j3-tier-{tmp_path.name}"
    arm_tier = arms_.Arm(
        name="current",
        run_id=run_id_tier,
        model="openai/c.cap_gateway.coding_codex",
        skills=[],
        mcp_servers=[],
        variant="",
    )
    local_tier = Path("/tmp/harbor-jobs") / run_id_tier
    try:
        plan_tier = harbor_job.plan_arm(args, arm_tier, [], [], True, "https://ws.example", SANDBOX_TOKEN_COMMAND, 1)
        assert "bypass_sandbox=true" not in plan_tier.cmd
        assert any(tok.startswith("codex_requirements=") for tok in plan_tier.cmd)
        assert any(tok.startswith("codex_model_catalog=") for tok in plan_tier.cmd)
        managed_toml = tomllib.loads((local_tier / "codex-settings" / "managed_config.toml").read_text(encoding="utf-8"))
        req_toml = tomllib.loads((local_tier / "codex-policy-tier" / "requirements.toml").read_text(encoding="utf-8"))
        assert managed_toml["model_catalog_json"] == "/etc/codex/model-catalog.json"
        assert req_toml["model_catalog_json"] == "/etc/codex/model-catalog.json"
        assert req_toml["allowed_sandbox_modes"] == ["read-only", "workspace-write"]
    finally:
        harbor_job.shutil.rmtree(local_tier, ignore_errors=True)
