"""Eval-parity tests pinning kit validation, TF client-files rendering, and Harbor trial settings against M17's ug@1d6e0abe3494 golden."""

from __future__ import annotations

import asyncio
import copy
import importlib.util
import json
import os
import re
import shutil
import subprocess
import tomllib
from pathlib import Path
from types import SimpleNamespace

import pytest

import harbor_job
from cap_harbor import databricks_sandbox

HARBOR_ROOT = Path(__file__).resolve().parents[2] / "evals" / "harbor"
REPO = HARBOR_ROOT.parents[1]
GOLDEN_DIR = Path(__file__).resolve().parent / "fixtures" / "agent-native-golden"
CLIENT_FILES_DIR = REPO / "infra" / "terraform" / "workspace" / "modules" / "client-files"
DEV_KIT = REPO / "config" / "dev" / "kit.yaml"
STANDARD_CLAUDE_60 = REPO / "policies" / "claude" / "standard" / "managed-settings.d" / "60-cap-standard.json"
JOBS_YML = REPO / "bundles" / "evals" / "resources" / "jobs.yml"
HOMEBREW_TERRAFORM = "/opt/homebrew/bin/terraform"


def _load_cac():
    cac_path = REPO / "ops" / "cap_kit_ops" / "coding_agent_config.py"
    spec = importlib.util.spec_from_file_location("_test_cac_eval_parity", cac_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _terraform_bin() -> str:
    tf = os.environ.get("TERRAFORM") or (
        HOMEBREW_TERRAFORM
        if os.path.isfile(HOMEBREW_TERRAFORM) and os.access(HOMEBREW_TERRAFORM, os.X_OK)
        else shutil.which("terraform")
    )
    if not tf:
        pytest.skip("terraform binary not found")
    return tf


def _render_client_files(cfg: dict, tmp_path: Path) -> dict[str, str]:
    tmp_path.mkdir(parents=True, exist_ok=True)
    cfg_path = tmp_path / "coding-agent-config.json"
    cfg_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    cmd = [
        _terraform_bin(),
        f"-chdir={CLIENT_FILES_DIR}",
        "console",
        "-var=environment=dev",
        "-var=repo=../../../../..",
        f"-var=kit_file={DEV_KIT}",
        f"-var=config_file={cfg_path}",
    ]
    res = subprocess.run(cmd, input="jsonencode(local.files)\n", text=True, capture_output=True, check=True, timeout=30)
    return json.loads(json.loads(res.stdout.strip()))


def _validate_dev_cfg(cfg: dict) -> list[str]:
    cac = _load_cac()
    return cac.validate_coding_agent_config(
        cfg,
        env="dev",
        catalog="austin_choi_coding_agent_sandbox",
        extra_model_services=["coding_opus"],
        defined_model_services={"coding_default", "coding_fast", "coding_codex", "coding_opus", "cap_assistant"},
        policy_tiers=["standard"],
    )


def _parse_ug_report(report_text: str) -> tuple[list[str], list[tuple[str, str]]]:
    """Return (applied_paths, skipped_path_note_pairs) from ug --dry-run report."""
    applied: list[str] = []
    skipped: list[tuple[str, str]] = []
    for line in report_text.splitlines():
        s = line.strip()
        if s.startswith("[applied] "):
            applied.append(s[len("[applied] ") :].strip())
        elif s.startswith("[overrode Unity Gateway default] "):
            applied.append(s[len("[overrode Unity Gateway default] ") :].split(" — ", 1)[0].strip())
        elif s.startswith("[skipped] "):
            body = s[len("[skipped] ") :]
            key, note = body.split(" — ", 1)
            skipped.append((key.strip(), note.strip()))
    return applied, skipped


def _get_dot_path(doc: dict, dot_path: str):
    cur = doc
    for seg in dot_path.split("."):
        cur = cur[seg]
    return cur


def _merge_claude_dropins(dropins: list[dict]) -> dict:
    """Simulate Claude Code's managed-settings.d merge: scalars/nested dicts merge by key (later wins), arrays concatenate."""
    merged: dict = {}
    for d in dropins:
        for k, v in d.items():
            if isinstance(v, dict) and isinstance(merged.get(k), dict):
                merged[k] = _merge_claude_dropins([merged[k], v])
            elif isinstance(v, list) and isinstance(merged.get(k), list):
                merged[k] = [*merged[k], *v]
            else:
                merged[k] = copy.deepcopy(v)
    return merged


def test_golden_a_claude_parity_validator_renderer_and_trial_settings(tmp_path: Path) -> None:
    """Parity contract (Rules 1-4) against M17 Golden (a): Claude managed_settings + UG-reserved apiKeyHelper."""
    draft = json.loads((GOLDEN_DIR / "drafts" / "a-claude-managed-settings.json").read_text(encoding="utf-8"))
    ug_rendered = json.loads((GOLDEN_DIR / "expected" / "a-claude-managed-settings.json").read_text(encoding="utf-8"))
    ug_report = (GOLDEN_DIR / "expected" / "a-claude-report.txt").read_text(encoding="utf-8")
    applied, skipped = _parse_ug_report(ug_report)

    # Rule 2: Every key ug [skipped] is REFUSED by the kit validator with ug's verbatim note text.
    errs = _validate_dev_cfg(draft)
    assert skipped == [("apiKeyHelper", "Runs `ug auth-token`, which signs in as the developer.")]
    for key, note in skipped:
        assert any(f"{key} is reserved by Unity Gateway: {note}" in e for e in errs), errs

    # Clean draft (without the refused key) validates cleanly.
    clean = copy.deepcopy(draft)
    del clean["enabled_agents"][0]["config"]["agent_native_config"]["claude_code"]["managed_settings"]["apiKeyHelper"]
    assert _validate_dev_cfg(clean) == []

    # Render developer drop-ins via Terraform modules/client-files.
    files = _render_client_files(clean, tmp_path)
    dropin_prefix = "policies/claude/dev/managed-settings.d/"
    dev_dir = tmp_path / "dev-dropins"
    dev_dir.mkdir()
    for rel, content in files.items():
        if rel.startswith(dropin_prefix):
            (dev_dir / Path(rel).name).write_text(content, encoding="utf-8")

    dropin_52 = json.loads((dev_dir / "52-cap-agent-native.json").read_text(encoding="utf-8"))

    # Rule 1: Every key ug [applied] appears in 52-cap-agent-native.json with the same value (for permissions.deny, admin subset).
    assert "alwaysThinkingEnabled" in applied
    assert dropin_52["alwaysThinkingEnabled"] == ug_rendered["alwaysThinkingEnabled"]
    assert "permissions.deny" in applied
    assert set(dropin_52["permissions"]["deny"]) <= set(ug_rendered["permissions"]["deny"])

    # Rule 4: UG-owned additions stay in 50-/55-/60-, NEVER in 52-cap-agent-native.json.
    for ug_owned in (
        "apiKeyHelper",
        "availableModels",
        "enforceAvailableModels",
        "modelPicker",
        "env",
        "enabledPlugins",
        "extraKnownMarketplaces",
        "prependPlugins",
    ):
        assert ug_owned not in dropin_52

    # Harbor eval trial settings pick up 52-cap-agent-native.json automatically.
    trial_dir = harbor_job.write_trial_settings(
        dev_dir,
        tmp_path / "trial-settings",
        databricks_sandbox.SANDBOX_TOKEN_COMMAND,
        mcp_servers=("system-ai-genie_one_mcp",),
        model="austin_choi_coding_agent_sandbox.cap_gateway.coding_default",
    )
    trial_52 = json.loads((trial_dir / "52-cap-agent-native.json").read_text(encoding="utf-8"))
    assert trial_52["alwaysThinkingEnabled"] is True
    assert trial_52["permissions"]["deny"] == ["Bash(rm -rf:*)", "Read(./.env)"]

    # Rule 3: Effective concatenated permissions.deny (52- + 60-standard) is a superset of ug's rendered deny list (WebSearch included).
    tier_60 = json.loads(STANDARD_CLAUDE_60.read_text(encoding="utf-8"))
    effective_trial = _merge_claude_dropins(
        [json.loads(p.read_text(encoding="utf-8")) for p in sorted(trial_dir.glob("*.json"))] + [tier_60]
    )
    assert set(effective_trial["permissions"]["deny"]) >= set(ug_rendered["permissions"]["deny"])
    assert "WebSearch" in effective_trial["permissions"]["deny"]

    # UG default-class override: env.ENABLE_PROMPT_CACHING_1H="0" in 52- overrides 50-cap-gateway.json ("1").
    override_cfg = copy.deepcopy(clean)
    override_cfg["enabled_agents"][0]["config"]["agent_native_config"]["claude_code"]["managed_settings"]["env"] = {
        "ENABLE_PROMPT_CACHING_1H": "0"
    }
    assert _validate_dev_cfg(override_cfg) == []
    override_files = _render_client_files(override_cfg, tmp_path / "ov")
    ov_50 = json.loads(override_files[f"{dropin_prefix}50-cap-gateway.json"])
    ov_52 = json.loads(override_files[f"{dropin_prefix}52-cap-agent-native.json"])
    assert ov_50["env"]["ENABLE_PROMPT_CACHING_1H"] == "1"
    assert _merge_claude_dropins([ov_50, ov_52])["env"]["ENABLE_PROMPT_CACHING_1H"] == "0"


def test_golden_b_codex_kit_owned_requirements_refused_and_config_matches(tmp_path: Path) -> None:
    """Amended Rule 1 against M17 Golden (b): kit-owned requirements refused; codex.config matches ug golden."""
    draft = json.loads((GOLDEN_DIR / "drafts" / "b-codex-config-requirements.json").read_text(encoding="utf-8"))
    ug_cfg = tomllib.loads((GOLDEN_DIR / "expected" / "b-codex-config.toml").read_text(encoding="utf-8"))

    # Kit-owned requirements keys in (b) are refused with "owned by the kit's codex-requirements.toml.tftpl".
    errs = _validate_dev_cfg(draft)
    assert any("allowed_sandbox_modes is owned by the kit's codex-requirements.toml.tftpl" in e for e in errs), errs
    assert any("allowed_approval_policies is owned by the kit's codex-requirements.toml.tftpl" in e for e in errs), errs

    # Stripping the kit-owned requirements leaves codex.config valid and matching ug's golden config.toml (excluding ug's `model`).
    clean = copy.deepcopy(draft)
    del clean["enabled_agents"][1]["config"]["agent_native_config"]["codex"]["requirements"]
    assert _validate_dev_cfg(clean) == []

    files = _render_client_files(clean, tmp_path)
    kit_cfg = tomllib.loads(files["policies/codex/dev/config.toml"])
    assert "model" not in kit_cfg
    assert kit_cfg == {k: v for k, v in ug_cfg.items() if k != "model"}


def test_golden_b2_codex_applied_requirements_and_harbor_eval_parity(tmp_path: Path) -> None:
    """Amended Rule 1 against M17 Golden (b2): non-kit-owned requirements + config match ug golden AND reach Codex trials."""
    draft = json.loads(
        (GOLDEN_DIR / "drafts" / "b2-codex-non-kit-owned-requirements.json").read_text(encoding="utf-8")
    )
    ug_cfg = tomllib.loads((GOLDEN_DIR / "expected" / "b2-codex-config.toml").read_text(encoding="utf-8"))
    ug_req = tomllib.loads((GOLDEN_DIR / "expected" / "b2-codex-requirements.toml").read_text(encoding="utf-8"))
    ug_report = (GOLDEN_DIR / "expected" / "b2-codex-report.txt").read_text(encoding="utf-8")
    applied, skipped = _parse_ug_report(ug_report)
    assert skipped == []
    assert set(applied) == {"allow_login_shell", "allow_appshots", "model_reasoning_effort", "history.persistence"}

    # Clean validation with 0 errors.
    assert _validate_dev_cfg(draft) == []

    # Render via modules/client-files.
    files = _render_client_files(draft, tmp_path)
    codex_dir = tmp_path / "codex-env"
    codex_dir.mkdir()
    for name in ("config.toml", "requirements.toml", "model-catalog.json", "managed_config.toml"):
        (codex_dir / name).write_text(files[f"policies/codex/dev/{name}"], encoding="utf-8")

    kit_cfg = tomllib.loads((codex_dir / "config.toml").read_text(encoding="utf-8"))
    kit_req = tomllib.loads((codex_dir / "requirements.toml").read_text(encoding="utf-8"))

    # Every applied key matches ug's golden file with the exact same value, without UG-owned provider lock or model.
    assert kit_cfg["model_reasoning_effort"] == ug_cfg["model_reasoning_effort"] == "high"
    assert kit_cfg["history"]["persistence"] == ug_cfg["history"]["persistence"] == "none"
    assert "model" not in kit_cfg
    assert kit_req["allow_login_shell"] is ug_req["allow_login_shell"] is False
    assert kit_req["allow_appshots"] is ug_req["allow_appshots"] is False
    assert "model_provider" not in kit_req
    assert "model_providers" not in kit_req

    # Harbor Codex trial settings snapshot config.toml and preserve requirements.toml native keys while swapping MCP to HTTP.
    servers = [{"name": "system-ai-genie_one_mcp", "url": "https://ws.example/ai-gateway/mcp-services/system.ai.genie_one_mcp"}]
    trial_codex = harbor_job.write_codex_trial_settings(
        tmp_path / "trial-codex",
        "https://ws.example",
        databricks_sandbox.SANDBOX_TOKEN_COMMAND,
        codex_dir / "model-catalog.json",
        servers,
        codex_config=codex_dir / "config.toml",
    )
    assert tomllib.loads((trial_codex / "config.toml").read_text(encoding="utf-8")) == kit_cfg

    trial_tier = harbor_job.write_codex_policy_tier(codex_dir, tmp_path / "trial-tier", servers)
    trial_req = tomllib.loads((trial_tier / "requirements.toml").read_text(encoding="utf-8"))
    assert trial_req["allow_login_shell"] is False
    assert trial_req["allow_appshots"] is False
    assert trial_req["allowed_sandbox_modes"] == ["read-only", "workspace-write"]
    assert trial_req["feedback"] == {"enabled": False}
    assert trial_req["mcp_servers"] == {
        "system-ai-genie_one_mcp": {"identity": {"url": servers[0]["url"]}}
    }

    # plan_arm emits --ek codex_config=... when config.toml exists and omits it when absent.
    arm = SimpleNamespace(name="current", model="openai/cat.cap_gateway.coding_codex", run_id="run-codex-parity", variant="")
    args_with = SimpleNamespace(
        agent="codex",
        agent_version="0.166.0",
        agent_kwarg=["reasoning_effort=medium"],
        policy_tier_kwarg=[],
        claude_settings=[],
        codex_model_catalog=str(codex_dir / "model-catalog.json"),
        codex_config=str(codex_dir / "config.toml"),
        policy_tier=str(codex_dir),
        suite="suites/smoke.yaml",
        dataset=None,
        include=[],
        task=None,
        task_path=None,
        attempts=1,
        n_concurrent=1,
        image_schema=None,
    )
    plan_with = harbor_job.plan_arm(args_with, arm, ["system.ai.genie_one_mcp"], [], True, "https://ws.example", databricks_sandbox.SANDBOX_TOKEN_COMMAND, 1)
    assert any(tok.startswith("codex_config=") and tok.endswith("config.toml") for tok in plan_with.cmd)

    # Absent config.toml -> omitted cleanly without error.
    (codex_dir / "config.toml").unlink()
    arm_no = SimpleNamespace(name="current", model="openai/cat.cap_gateway.coding_codex", run_id="run-codex-no-cfg", variant="")
    plan_without = harbor_job.plan_arm(args_with, arm_no, [], [], True, "https://ws.example", databricks_sandbox.SANDBOX_TOKEN_COMMAND, 1)
    assert not any(tok.startswith("codex_config=") for tok in plan_without.cmd)


def test_golden_c_legacy_agent_native_settings_refused() -> None:
    """M17 Golden (c): ug applies legacy agent_native_settings, while kit explicitly refuses it with migration guidance."""
    draft = json.loads((GOLDEN_DIR / "drafts" / "c-legacy-agent-native-settings.json").read_text(encoding="utf-8"))
    errs = _validate_dev_cfg(draft)
    assert any(
        "agent_native_settings is removed; move its keys under agent_native_config.claude_code.managed_settings" in e
        for e in errs
    ), errs


def test_databricks_sandbox_installs_and_cleans_up_codex_config(tmp_path: Path) -> None:
    """DatabricksSandboxEnvironment._install_codex_settings uploads /etc/codex/config.toml when set and removes stale copies when unset."""
    mc = tmp_path / "managed_config.toml"
    mc.write_text('model_provider = "cap_gateway"\n', encoding="utf-8")
    cat = tmp_path / "model-catalog.json"
    cat.write_text('{"models": []}\n', encoding="utf-8")
    req = tmp_path / "requirements.toml"
    req.write_text('allow_login_shell = false\n', encoding="utf-8")
    cfg = tmp_path / "config.toml"
    cfg.write_text('model_reasoning_effort = "high"\n', encoding="utf-8")

    # 1. With codex_config set -> uploaded and chmodded, not deleted.
    env_with = object.__new__(databricks_sandbox.DatabricksSandboxEnvironment)
    env_with._codex_config = cfg
    env_with._codex_managed_config = mc
    env_with._codex_requirements = req
    env_with._codex_model_catalog = cat
    env_with.logger = SimpleNamespace(info=lambda *a, **k: None)
    uploaded: list[tuple[Path, str]] = []
    exec_cmds: list[str] = []

    async def _upload(src, dst):
        uploaded.append((src, dst))

    async def _exec(cmd, user="root"):
        exec_cmds.append(cmd)
        return SimpleNamespace(return_code=0, stdout="", stderr="")

    env_with.upload_file = _upload
    env_with.exec = _exec
    asyncio.run(env_with._install_codex_settings())
    assert (cfg, "/etc/codex/config.toml") in uploaded
    assert "/etc/codex/config.toml" in exec_cmds[0]
    assert "rm -f" not in exec_cmds[0]

    # 2. Without codex_config -> stale /etc/codex/config.toml is removed.
    env_without = object.__new__(databricks_sandbox.DatabricksSandboxEnvironment)
    env_without._codex_config = None
    env_without._codex_managed_config = mc
    env_without._codex_requirements = req
    env_without._codex_model_catalog = cat
    env_without.logger = SimpleNamespace(info=lambda *a, **k: None)
    uploaded2: list[tuple[Path, str]] = []
    exec_cmds2: list[str] = []

    async def _upload2(src, dst):
        uploaded2.append((src, dst))

    async def _exec2(cmd, user="root"):
        exec_cmds2.append(cmd)
        return SimpleNamespace(return_code=0, stdout="", stderr="")

    env_without.upload_file = _upload2
    env_without.exec = _exec2
    asyncio.run(env_without._install_codex_settings())
    assert not any(dst == "/etc/codex/config.toml" for _, dst in uploaded2)
    assert "rm -f /etc/codex/config.toml" in exec_cmds2[0]


def test_codex_job_wires_per_env_config_and_requirements() -> None:
    text = JOBS_YML.read_text(encoding="utf-8")
    assert "/Volumes/${var.catalog}/cap_gateway/clients/policies/codex/${var.environment}/config.toml" in text
    assert re.search(
        r"--policy-tier\s+-\s+/Volumes/\$\{var\.catalog\}/cap_gateway/clients/policies/codex/\$\{var\.environment\}(?=\s|$)",
        text,
    )
