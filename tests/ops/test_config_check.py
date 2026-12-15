"""Tests for .github/workflows/config-check.yml's model-service and kill-switch rules."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[2]
CONFIG_CHECK = REPO / ".github/workflows/config-check.yml"
STEP_NAME = "Model services exist, get grants, and match the Codex catalog"


def _model_step_script() -> str:
    wf = yaml.safe_load(CONFIG_CHECK.read_text())
    for step in wf["jobs"]["check"]["steps"]:
        if step.get("name") == STEP_NAME:
            return step["run"]
    raise AssertionError(f"Step {STEP_NAME!r} not found in {CONFIG_CHECK}")


def _run_model_step(tmp_path: Path, *, kill_switch: list[str] | None = None, add_dev_model: str | None = None) -> subprocess.CompletedProcess[str]:
    if not shutil.which("yq") or not shutil.which("jq"):
        pytest.skip("yq and jq are required to execute config-check's model step")
    shutil.copytree(REPO / "bundles/core", tmp_path / "bundles/core")
    shutil.copytree(REPO / "config/dev", tmp_path / "config/dev")
    (tmp_path / "ops/cap_kit_ops/data").mkdir(parents=True, exist_ok=True)
    shutil.copy2(REPO / "ops/cap_kit_ops/coding_agent_config.py", tmp_path / "ops/cap_kit_ops/coding_agent_config.py")
    shutil.copy2(
        REPO / "ops/cap_kit_ops/data/agent_native_ownership.json",
        tmp_path / "ops/cap_kit_ops/data/agent_native_ownership.json",
    )
    (tmp_path / "policies/codex/standard").mkdir(parents=True, exist_ok=True)
    shutil.copy2(REPO / "policies/codex/standard/requirements.toml", tmp_path / "policies/codex/standard/requirements.toml")
    if kill_switch is not None:
        (tmp_path / "config/dev/kill-switch.json").write_text(json.dumps({"killed_model_services": kill_switch}) + "\n")
    if add_dev_model is not None:
        cfg_path = tmp_path / "config/dev/coding-agent-config.json"
        cfg = json.loads(cfg_path.read_text())
        cfg["enabled_agents"][0]["config"]["models"]["model_services"].append(add_dev_model)
        cfg_path.write_text(json.dumps(cfg, indent=2) + "\n")
    env = {"HOME": os.environ.get("HOME", str(tmp_path)), "PATH": os.environ.get("PATH", "/usr/bin:/bin:/opt/homebrew/bin"), "RENDERED": str(tmp_path / "no-rendered")}
    return subprocess.run(["bash", "-c", _model_step_script()], cwd=tmp_path, env=env, capture_output=True, text=True, check=False)


def test_config_check_accepts_cap_assistant_in_kill_switch(tmp_path: Path) -> None:
    res = _run_model_step(tmp_path, kill_switch=["cap_assistant"])
    assert res.returncode == 0, res.stdout + res.stderr


def test_config_check_accepts_cap_assistant_alongside_org_service_in_kill_switch(tmp_path: Path) -> None:
    res = _run_model_step(tmp_path, kill_switch=["coding_fast", "cap_assistant"])
    assert res.returncode == 0, res.stdout + res.stderr


def test_config_check_rejects_unknown_service_in_kill_switch(tmp_path: Path) -> None:
    res = _run_model_step(tmp_path, kill_switch=["not_a_real_service"])
    assert res.returncode != 0
    assert "kills nothing" in res.stdout + res.stderr


def test_config_check_still_rejects_cap_assistant_in_developer_coding_agent_config(tmp_path: Path) -> None:
    catalog = yaml.safe_load((REPO / "config/dev/kit.yaml").read_text())["catalog"]
    res = _run_model_step(tmp_path, add_dev_model=f"{catalog}.cap_gateway.cap_assistant")
    assert res.returncode != 0
    assert "gets no EXECUTE grants" in res.stdout + res.stderr
