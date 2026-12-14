"""Tests for hash-checked BYO wheelhouse transfer into Databricks Sandboxes (wip/next13-byo-wheelhouse-transfer).

Verifies:
1. `harbor_job.plan_arm` validates and snapshots local/Volume `command_pip_find_links` wheelhouses OUTSIDE
   Harbor's `-o` dir (`/tmp/harbor-byo-wheelhouse/<run_id>`), passes JSON-encoded `pip_find_links=<snapshot>` and
   `wheelhouse_digest=<sha256>`, never exports wheel files via `copy_out`, and keeps `arm_config` deterministic across
   run_ids without leaking ephemeral `/tmp/harbor-*` paths.
2. `CapCommandAgent.install` verifies `wheelhouse_digest` BEFORE transferring, uploads every wheelhouse file into
   `/etc/cap-byo-agent/wheelhouse`, verifies the transferred bytes inside the Sandbox via `_sandbox_wheelhouse_verify_script`,
   sets root-owned read-only permissions, and points `pip --no-index --find-links` at `/etc/cap-byo-agent/wheelhouse`
   (NEVER the host/Volume path).
3. Fail-closed checks on 1-byte tamper, extra/missing files, symlinks, empty/missing wheelhouses, bad digests,
   and `wheelhouse_digest` paired with a remote URL or missing `setup_requirements_file`.
4. `infra/terraform/workspace/eval_results.tf` keeps `cap-trial` off `study_config` (grants unchanged).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import shlex
import shutil
import subprocess
import sys
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import harbor_job
from cap_harbor import command_agent as ca
from cap_harbor import results
from harbor.cli.utils import parse_kwargs as harbor_parse_kwargs
from harbor.environments.base import ExecResult


def _make_wheelhouse(root: Path) -> tuple[Path, Path, str]:
    wh = root / "study_config_byo" / "wheelhouse"
    wh.mkdir(parents=True)
    whl_bytes = b"PK\x03\x04fake-private-wheel-v1"
    extra_bytes = b"PK\x03\x04helper-dep-wheel-v1"
    (wh / "cap_private_demo-0.1.0-py3-none-any.whl").write_bytes(whl_bytes)
    (wh / "helper_dep-0.2.0-py3-none-any.whl").write_bytes(extra_bytes)
    whl_sha = hashlib.sha256(whl_bytes).hexdigest()
    lock = root / "requirements.lock"
    lock.write_text(f"cap-private-demo==0.1.0 --hash=sha256:{whl_sha}\n", encoding="utf-8")
    _, digest = ca.validate_wheelhouse_dir(wh)
    return wh, lock, digest


def _make_plan_args(tmp_path: Path, wh_path: str, lock: Path, cfg_dir: Path) -> SimpleNamespace:
    dev_settings = tmp_path / "dev-settings"
    dev_settings.mkdir(exist_ok=True)
    (dev_settings / "50-cap-gateway.json").write_text(
        json.dumps({"apiKeyHelper": "echo tok", "env": {"ANTHROPIC_DEFAULT_HAIKU_MODEL": "c.cap_gateway.coding_fast"}}),
        encoding="utf-8",
    )
    policy_tier = tmp_path / "policy-tier"
    policy_tier.mkdir(exist_ok=True)
    (policy_tier / "60-cap-standard.json").write_text('{"permissions":{"defaultMode":"dontAsk"}}\n', encoding="utf-8")
    return SimpleNamespace(
        agent="command",
        agent_version="",
        claude_settings=[],
        claude_dropins_dir="",
        claude_instructions_file="",
        subagents_dir="",
        developer_settings=str(dev_settings),
        policy_tier=str(policy_tier),
        policy_tier_kwarg=[],
        agent_kwarg=[],
        mcp_cassettes_dir="",
        command_argv_json='["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
        command_setup_requirements=str(lock),
        command_pip_find_links=wh_path,
        command_allow_apt_venv=False,
        command_config_dir=str(cfg_dir),
        command_env_allowlist=[],
        suite="suites/smoke.yaml",
        dataset="",
        include=[],
        task_path="",
        task="",
        attempts=1,
        n_concurrent=1,
        image_schema="",
    )


class _RecordingEnv:
    default_user = "sandbox-agent"

    def __init__(self, *, run_verify_locally: Path | None = None):
        self.uploads: dict[str, bytes] = {}
        self.exec_calls: list[dict] = []
        self._sandbox_root = run_verify_locally

    async def upload_file(self, src: Path, dst: str) -> None:
        raw = Path(src).read_bytes()
        self.uploads[dst] = raw
        if self._sandbox_root is not None and dst.startswith(ca.CAP_BYO_WHEELHOUSE_DIR + "/"):
            rel = dst.removeprefix(ca.CAP_BYO_WHEELHOUSE_DIR + "/")
            local_dst = self._sandbox_root / rel
            local_dst.parent.mkdir(parents=True, exist_ok=True)
            local_dst.write_bytes(raw)

    async def exec(self, command: str, cwd=None, env=None, timeout_sec=None, user=None):
        self.exec_calls.append({"command": command, "env": dict(env or {}), "user": user})
        if self._sandbox_root is not None and "WHEELHOUSE_DIGEST_MISMATCH" in command:
            # Execute the exact shell-unquoted python verification script against the simulated in-Sandbox directory.
            script = shlex.split(command)[-1].replace(repr(ca.CAP_BYO_WHEELHOUSE_DIR), repr(str(self._sandbox_root)))
            proc = subprocess.run([sys.executable, "-I", "-c", script], capture_output=True, text=True)
            return ExecResult(stdout=proc.stdout, stderr=proc.stderr, return_code=proc.returncode)
        return ExecResult(stdout="ok", stderr="", return_code=0)


def test_plan_arm_snapshots_wheelhouse_and_command_agent_transfers_into_sandbox(tmp_path: Path):
    wh, lock, expected_digest = _make_wheelhouse(tmp_path)
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir()
    (cfg_dir / "driver.py").write_text("print('ok')\n", encoding="utf-8")

    a = _make_plan_args(tmp_path, str(wh), lock, cfg_dir)
    run_id = f"job-wh-transfer-{tmp_path.name}"
    arm = SimpleNamespace(
        name="current",
        run_id=run_id,
        model="anthropic/c.cap_gateway.coding_opus",
        variant="study:byo-v1",
        agent="command",
        command_argv_json=a.command_argv_json,
        command_setup_requirements=str(lock),
        command_pip_find_links=str(wh),
        command_config_dir=str(cfg_dir),
        command_env_allowlist=(),
        subagents_dir="",
        instructions_file="",
        claude_dropins_dir="",
    )
    plan = harbor_job.plan_arm(
        a, arm, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
    )
    try:
        # 1. plan_arm snapshots wheelhouse and passes JSON-encoded string --ak values so Harbor CLI parse_kwargs
        # round-trips every string kwarg as an exact str (never silently decoding argv to list or hex to int).
        parsed_kwargs = harbor_parse_kwargs(plan.agent_kwargs)
        assert isinstance(parsed_kwargs["command_argv_json"], str)
        assert isinstance(parsed_kwargs["setup_requirements_file"], str)
        assert isinstance(parsed_kwargs["pip_find_links"], str)
        assert isinstance(parsed_kwargs["wheelhouse_digest"], str)
        assert isinstance(parsed_kwargs["config_dir"], str)
        opts = ca.CapCommandOptions.model_validate(parsed_kwargs)
        assert opts.wheelhouse_digest == expected_digest
        snap_dir = Path(parsed_kwargs["pip_find_links"])
        assert plan.wheelhouse_snapshot == snap_dir
        assert snap_dir.is_dir()
        assert plan.local_out not in snap_dir.parents and snap_dir != plan.local_out
        assert not (plan.local_out / "byo-wheelhouse").exists()
        assert parsed_kwargs["wheelhouse_digest"] == expected_digest
        assert str(wh) not in parsed_kwargs["pip_find_links"]

        # 2. arm_config & provenance labels keep digest deterministic and never leak /tmp/harbor-* paths
        cfg = harbor_job.arm_config(a, plan, results.digest)
        assert cfg["byo_wheelhouse"] == expected_digest
        assert "/tmp/harbor-jobs/" not in json.dumps(cfg)
        assert "/tmp/harbor-byo-wheelhouse/" not in json.dumps(cfg)
        assert run_id not in json.dumps(cfg)
        labels = harbor_job.build_arm_provenance_labels(a, plan, results.digest)
        assert labels["byo_wheelhouse_digest"] == expected_digest

        # 3. CapCommandAgent.install transfers every wheelhouse file into /etc/cap-byo-agent/wheelhouse,
        # verifies the in-Sandbox digest, and points pip --find-links at /etc/cap-byo-agent/wheelhouse (NEVER host path!)
        logs_dir = tmp_path / "logs"
        logs_dir.mkdir()
        sim_sandbox_wh = tmp_path / "sim-sandbox-wh"
        env = _RecordingEnv(run_verify_locally=sim_sandbox_wh)
        agent = ca.CapCommandAgent(
            logs_dir=logs_dir,
            model_name="anthropic/c.cap_gateway.coding_opus",
            **parsed_kwargs,
        )
        asyncio.run(agent.install(env))

        assert f"{ca.CAP_BYO_WHEELHOUSE_DIR}/cap_private_demo-0.1.0-py3-none-any.whl" in env.uploads
        assert f"{ca.CAP_BYO_WHEELHOUSE_DIR}/helper_dep-0.2.0-py3-none-any.whl" in env.uploads
        assert env.uploads[f"{ca.CAP_BYO_WHEELHOUSE_DIR}/cap_private_demo-0.1.0-py3-none-any.whl"] == (
            wh / "cap_private_demo-0.1.0-py3-none-any.whl"
        ).read_bytes()

        # Verify in-Sandbox chown/chmod + digest verification ran
        verify_cmds = [c["command"] for c in env.exec_calls if "WHEELHOUSE_DIGEST_MISMATCH" in c["command"]]
        assert len(verify_cmds) == 1
        assert f"chown -R root:root {ca.CAP_BYO_WHEELHOUSE_DIR}" in verify_cmds[0]
        assert f"chmod -R a+rX,a-w {ca.CAP_BYO_WHEELHOUSE_DIR}" in verify_cmds[0]

        # Verify pip install uses /etc/cap-byo-agent/wheelhouse and NEVER references host/Volume or snapshot paths!
        pip_cmds = [c["command"] for c in env.exec_calls if "--only-binary=:all:" in c["command"]]
        assert len(pip_cmds) == 1
        assert f"--no-index --find-links {ca.CAP_BYO_WHEELHOUSE_DIR}" in pip_cmds[0]
        assert str(wh) not in pip_cmds[0]
        assert str(snap_dir) not in pip_cmds[0]
    finally:
        shutil.rmtree(plan.local_out, ignore_errors=True)
        if plan.wheelhouse_snapshot is not None:
            shutil.rmtree(plan.wheelhouse_snapshot, ignore_errors=True)


def test_command_agent_refuses_tampered_wheelhouse_before_upload_or_pip(tmp_path: Path):
    wh, lock, expected_digest = _make_wheelhouse(tmp_path)
    # Tamper 1 byte after computing expected_digest
    (wh / "cap_private_demo-0.1.0-py3-none-any.whl").write_bytes(b"PK\x03\x04TAMPERED-wheel-v1")

    logs_dir = tmp_path / "logs"
    logs_dir.mkdir()
    env = _RecordingEnv()
    agent = ca.CapCommandAgent(
        logs_dir=logs_dir,
        model_name="anthropic/c.cap_gateway.coding_opus",
        command_argv_json='["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
        setup_requirements_file=str(lock),
        pip_find_links=str(wh),
        wheelhouse_digest=expected_digest,
    )
    with pytest.raises(ValueError, match="wheelhouse digest mismatch"):
        asyncio.run(agent.install(env))

    # Zero wheelhouse files uploaded and zero pip commands executed!
    assert not any(dst.startswith(ca.CAP_BYO_WHEELHOUSE_DIR) for dst in env.uploads)
    assert not any("--only-binary=:all:" in c["command"] for c in env.exec_calls)


def test_sandbox_wheelhouse_verify_script_catches_tamper_extra_missing_and_symlink(tmp_path: Path):
    wh, _, digest = _make_wheelhouse(tmp_path)

    def run_verify(target: Path, want: str) -> subprocess.CompletedProcess[str]:
        script = ca._sandbox_wheelhouse_verify_script(str(target), want)
        return subprocess.run([sys.executable, "-I", "-c", script], capture_output=True, text=True)

    # 1. Exact match -> OK
    ok = run_verify(wh, digest)
    assert ok.returncode == 0 and "WHEELHOUSE_DIGEST_OK" in ok.stdout

    # 2. 1-byte tamper -> non-zero WHEELHOUSE_DIGEST_MISMATCH
    tampered = tmp_path / "tampered"
    shutil.copytree(wh, tampered)
    (tampered / "cap_private_demo-0.1.0-py3-none-any.whl").write_bytes(b"PK\x03\x04tampered")
    r_tamp = run_verify(tampered, digest)
    assert r_tamp.returncode != 0 and "WHEELHOUSE_DIGEST_MISMATCH" in r_tamp.stderr

    # 3. Extra unexpected wheel injected -> non-zero
    extra = tmp_path / "extra"
    shutil.copytree(wh, extra)
    (extra / "rogue-0.1.0-py3-none-any.whl").write_bytes(b"PK\x03\x04rogue")
    r_extra = run_verify(extra, digest)
    assert r_extra.returncode != 0 and "WHEELHOUSE_DIGEST_MISMATCH" in r_extra.stderr

    # 4. Missing file -> non-zero
    missing = tmp_path / "missing"
    shutil.copytree(wh, missing)
    (missing / "helper_dep-0.2.0-py3-none-any.whl").unlink()
    r_miss = run_verify(missing, digest)
    assert r_miss.returncode != 0 and "WHEELHOUSE_DIGEST_MISMATCH" in r_miss.stderr

    # 5. Symlink inside Sandbox wheelhouse -> non-zero WHEELHOUSE_SYMLINK
    sym_dir = tmp_path / "symlinked"
    shutil.copytree(wh, sym_dir)
    (sym_dir / "link.whl").symlink_to(sym_dir / "cap_private_demo-0.1.0-py3-none-any.whl")
    r_sym = run_verify(sym_dir, digest)
    assert r_sym.returncode != 0 and "WHEELHOUSE_SYMLINK" in r_sym.stderr


def test_wheelhouse_validation_edge_cases_and_remote_url_passthrough(tmp_path: Path):
    _, lock, digest = _make_wheelhouse(tmp_path)
    logs_dir = tmp_path / "logs"
    logs_dir.mkdir()

    # Missing directory refused
    with pytest.raises(ValueError, match="does not exist"):
        ca.validate_wheelhouse_dir(tmp_path / "nonexistent")

    # Empty directory refused
    empty = tmp_path / "empty_wh"
    empty.mkdir()
    with pytest.raises(ValueError, match="empty"):
        ca.validate_wheelhouse_dir(empty)

    # Symlink refused
    sym_wh = tmp_path / "sym_wh"
    sym_wh.mkdir()
    (sym_wh / "bad.whl").symlink_to(lock)
    with pytest.raises(ValueError, match="symlink"):
        ca.validate_wheelhouse_dir(sym_wh)

    # Malformed wheelhouse_digest refused
    with pytest.raises(ValueError, match="64-char lowercase hex"):
        ca.validate_wheelhouse_digest("not-a-sha")

    # wheelhouse_digest without setup_requirements_file refused
    env = _RecordingEnv()
    bad_agent = ca.CapCommandAgent(
        logs_dir=logs_dir,
        model_name="anthropic/c.cap_gateway.coding_opus",
        command_argv_json='["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
        wheelhouse_digest=digest,
    )
    with pytest.raises(ValueError, match="requires both setup_requirements_file and pip_find_links"):
        asyncio.run(bad_agent.install(env))

    # Remote https:// URL passes through untouched when wheelhouse_digest is absent, and refuses wheelhouse_digest
    remote_url = "https://packages.example.invalid/wheels/"
    assert ca.resolve_local_wheelhouse_dir(remote_url) is None
    remote_ok = ca.CapCommandAgent(
        logs_dir=logs_dir,
        model_name="anthropic/c.cap_gateway.coding_opus",
        command_argv_json='["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
        setup_requirements_file=str(lock),
        pip_find_links=remote_url,
    )
    env_remote = _RecordingEnv()
    asyncio.run(remote_ok.install(env_remote))
    assert not any(dst.startswith(ca.CAP_BYO_WHEELHOUSE_DIR) for dst in env_remote.uploads)
    pip_cmds = [c["command"] for c in env_remote.exec_calls if "--only-binary=:all:" in c["command"]]
    assert len(pip_cmds) == 1 and f"--no-index --find-links {remote_url}" in pip_cmds[0]

    remote_with_digest = ca.CapCommandAgent(
        logs_dir=logs_dir,
        model_name="anthropic/c.cap_gateway.coding_opus",
        command_argv_json='["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
        setup_requirements_file=str(lock),
        pip_find_links=remote_url,
        wheelhouse_digest=digest,
    )
    with pytest.raises(ValueError, match="cannot be set with a remote pip_find_links URL"):
        asyncio.run(remote_with_digest.install(_RecordingEnv()))


def test_plan_arm_command_kwargs_roundtrip_via_real_harbor_parse_kwargs(tmp_path: Path):
    """Every --ak kwarg emitted by plan_arm round-trips through real harbor.cli.utils.parse_kwargs into CapCommandOptions."""
    wh, lock, expected_digest = _make_wheelhouse(tmp_path)
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir()
    (cfg_dir / "driver.py").write_text("print('ok')\n", encoding="utf-8")

    # 1. Local wheelhouse + lockfile + config_dir + env_allowlist
    a = _make_plan_args(tmp_path, str(wh), lock, cfg_dir)
    a.command_env_allowlist = ["MODE=strict", "WORKERS=4"]
    arm = SimpleNamespace(
        name="current",
        run_id=f"job-ak-roundtrip-{tmp_path.name}",
        model="anthropic/c.cap_gateway.coding_opus",
        variant="study:ak-rt",
        agent="command",
        command_argv_json=a.command_argv_json,
        command_setup_requirements=str(lock),
        command_pip_find_links=str(wh),
        command_config_dir=str(cfg_dir),
        command_env_allowlist=("MODE=strict", "WORKERS=4"),
        subagents_dir="",
        instructions_file="",
        claude_dropins_dir="",
    )
    plan = harbor_job.plan_arm(
        a, arm, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
    )
    try:
        cli_ak = [plan.cmd[i + 1] for i in range(len(plan.cmd) - 1) if plan.cmd[i] == "--ak"]
        assert cli_ak == plan.agent_kwargs
        parsed = harbor_parse_kwargs(cli_ak)
        assert isinstance(parsed["command_argv_json"], str)
        assert json.loads(parsed["command_argv_json"]) == json.loads(a.command_argv_json)
        assert isinstance(parsed["setup_requirements_file"], str)
        assert isinstance(parsed["pip_find_links"], str)
        assert isinstance(parsed["wheelhouse_digest"], str) and parsed["wheelhouse_digest"] == expected_digest
        assert isinstance(parsed["config_dir"], str)
        assert parsed["env_allowlist"] == ["MODE=strict", "WORKERS=4"]
        opts = ca.CapCommandOptions.model_validate(parsed)
        assert opts.command_argv_json == parsed["command_argv_json"]
        assert opts.wheelhouse_digest == expected_digest
        assert opts.env_allowlist == ["MODE=strict", "WORKERS=4"]
    finally:
        shutil.rmtree(plan.local_out, ignore_errors=True)
        if plan.wheelhouse_snapshot is not None:
            shutil.rmtree(plan.wheelhouse_snapshot, ignore_errors=True)

    # 2. allow_apt_venv=true + remote URL passthrough + all-decimal 64-digit digest edge case
    a_apt = _make_plan_args(tmp_path, "", lock, cfg_dir)
    a_apt.command_allow_apt_venv = True
    arm_apt = SimpleNamespace(
        name="current",
        run_id=f"job-ak-apt-{tmp_path.name}",
        model="anthropic/c.cap_gateway.coding_opus",
        variant="study:ak-apt",
        agent="command",
        command_argv_json=a_apt.command_argv_json,
        command_setup_requirements=str(lock),
        command_pip_find_links="",
        command_config_dir="",
        command_env_allowlist=(),
        subagents_dir="",
        instructions_file="",
        claude_dropins_dir="",
    )
    plan_apt = harbor_job.plan_arm(
        a_apt, arm_apt, mcp=[], skill_dirs=[], with_tier=False, host="https://ws.example", token_command="echo tok", n_arms=1
    )
    try:
        parsed_apt = harbor_parse_kwargs(plan_apt.agent_kwargs)
        assert parsed_apt["allow_apt_venv"] is True
        opts_apt = ca.CapCommandOptions.model_validate(parsed_apt)
        assert opts_apt.allow_apt_venv is True
    finally:
        shutil.rmtree(plan_apt.local_out, ignore_errors=True)

    # All-decimal 64-digit hex digest would decode to int if unquoted, but JSON-encoding preserves exact str.
    all_digits = "1" * 64
    assert isinstance(harbor_parse_kwargs([f"wheelhouse_digest={all_digits}"])["wheelhouse_digest"], int)
    quoted_parsed = harbor_parse_kwargs(
        [
            f"command_argv_json={json.dumps(a.command_argv_json)}",
            f"wheelhouse_digest={json.dumps(all_digits)}",
        ]
    )
    assert quoted_parsed["wheelhouse_digest"] == all_digits
    assert isinstance(quoted_parsed["wheelhouse_digest"], str)
    assert ca.CapCommandOptions.model_validate(quoted_parsed).wheelhouse_digest == all_digits

    # Direct Harbor CLI manual list form still validates cleanly via CapCommandOptions as belt-and-suspenders.
    manual_parsed = harbor_parse_kwargs([f"command_argv_json={a.command_argv_json}"])
    assert isinstance(manual_parsed["command_argv_json"], list)
    assert ca.validate_command_argv(ca.CapCommandOptions.model_validate(manual_parsed).command_argv_json) == json.loads(
        a.command_argv_json
    )


def test_copy_out_never_exports_private_wheelhouse_files(tmp_path: Path):
    """Regression (must-fix #1): wheelhouse snapshot lives outside local_out so copy_out never exports wheels to harbor_runs/."""
    wh, lock, expected_digest = _make_wheelhouse(tmp_path)
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir()
    (cfg_dir / "driver.py").write_text("print('ok')\n", encoding="utf-8")

    a = _make_plan_args(tmp_path, str(wh), lock, cfg_dir)
    run_id = f"job-no-export-{tmp_path.name}"
    arm = SimpleNamespace(
        name="current",
        run_id=run_id,
        model="anthropic/c.cap_gateway.coding_opus",
        variant="study:no-export",
        agent="command",
        command_argv_json=a.command_argv_json,
        command_setup_requirements=str(lock),
        command_pip_find_links=str(wh),
        command_config_dir=str(cfg_dir),
        command_env_allowlist=(),
        subagents_dir="",
        instructions_file="",
        claude_dropins_dir="",
    )
    plan = harbor_job.plan_arm(
        a, arm, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
    )
    try:
        # Simulate Harbor writing result.json inside plan.local_out
        job_dir = plan.local_out / "2026-12-14__06-30-00"
        job_dir.mkdir(parents=True, exist_ok=True)
        (job_dir / "result.json").write_text('{"n_completed_trials": 1}\n', encoding="utf-8")

        exported_root = tmp_path / "harbor_runs" / run_id
        harbor_job.copy_out(plan.local_out, exported_root, workers=2)

        exported_paths = sorted(p.relative_to(exported_root).as_posix() for p in exported_root.rglob("*"))
        assert "2026-12-14__06-30-00/result.json" in exported_paths
        assert not any(p.endswith(".whl") for p in exported_paths), f"exported wheel files: {exported_paths}"
        assert not any("wheelhouse" in p.lower() for p in exported_paths), f"exported wheelhouse path: {exported_paths}"

        # Provenance digest is still recorded deterministically from the out-of-tree snapshot.
        cfg = harbor_job.arm_config(a, plan, results.digest)
        labels = harbor_job.build_arm_provenance_labels(a, plan, results.digest)
        assert cfg["byo_wheelhouse"] == expected_digest
        assert labels["byo_wheelhouse_digest"] == expected_digest
    finally:
        shutil.rmtree(plan.local_out, ignore_errors=True)
        if plan.wheelhouse_snapshot is not None:
            shutil.rmtree(plan.wheelhouse_snapshot, ignore_errors=True)


def test_plan_arm_fails_early_when_pip_find_links_lacks_requirements_lock(tmp_path: Path):
    """Regression (must-fix #2): plan_arm refuses local/remote command_pip_find_links without command_setup_requirements; absent passes."""
    wh, lock, _ = _make_wheelhouse(tmp_path)
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir()
    (cfg_dir / "driver.py").write_text("print('ok')\n", encoding="utf-8")

    def _run_case(links: str, suffix: str):
        run_id = f"job-early-{suffix}-{uuid.uuid4().hex[:8]}"
        a = _make_plan_args(tmp_path, links, lock, cfg_dir)
        a.command_setup_requirements = ""
        arm = SimpleNamespace(
            name="current",
            run_id=run_id,
            model="anthropic/c.cap_gateway.coding_opus",
            variant="study:early",
            agent="command",
            command_argv_json=a.command_argv_json,
            command_setup_requirements="",
            command_pip_find_links=links,
            command_config_dir=str(cfg_dir),
            command_env_allowlist=(),
            subagents_dir="",
            instructions_file="",
            claude_dropins_dir="",
        )
        return run_id, harbor_job.plan_arm(
            a, arm, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
        )

    # 1. Local wheelhouse without requirements lock -> fails early in plan_arm before staging any wheelhouse
    local_run_id = f"job-early-local-{uuid.uuid4().hex[:8]}"
    a_local = _make_plan_args(tmp_path, str(wh), lock, cfg_dir)
    a_local.command_setup_requirements = ""
    arm_local = SimpleNamespace(
        name="current",
        run_id=local_run_id,
        model="anthropic/c.cap_gateway.coding_opus",
        variant="study:early",
        agent="command",
        command_argv_json=a_local.command_argv_json,
        command_setup_requirements="",
        command_pip_find_links=str(wh),
        command_config_dir=str(cfg_dir),
        command_env_allowlist=(),
        subagents_dir="",
        instructions_file="",
        claude_dropins_dir="",
    )
    try:
        with pytest.raises(ValueError, match="requires --command-setup-requirements"):
            harbor_job.plan_arm(
                a_local, arm_local, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
            )
        assert not (Path("/tmp/harbor-byo-wheelhouse") / local_run_id).exists()
    finally:
        shutil.rmtree(Path("/tmp/harbor-jobs") / local_run_id, ignore_errors=True)
        shutil.rmtree(Path("/tmp/harbor-byo-wheelhouse") / local_run_id, ignore_errors=True)

    # 2. Remote https:// pip_find_links without requirements lock -> fails early in plan_arm
    with pytest.raises(ValueError, match="requires --command-setup-requirements"):
        _run_case("https://packages.example.invalid/wheels/", "remote")

    # 3. Absent pip_find_links without requirements lock -> succeeds cleanly
    _, plan_absent = _run_case("", "absent")
    try:
        assert plan_absent.wheelhouse_snapshot is None
        assert not any(kv.startswith(("pip_find_links=", "wheelhouse_digest=")) for kv in plan_absent.agent_kwargs)
    finally:
        shutil.rmtree(plan_absent.local_out, ignore_errors=True)


def test_wheelhouse_rejects_nested_subdirectories_and_nested_wheels(tmp_path: Path):
    """Regression (must-fix #3): pip --find-links does not recurse, so nested wheel subdirectories are refused fail-closed."""
    # Case A: wheels only in a subdirectory
    only_nested = tmp_path / "only-nested"
    (only_nested / "sub").mkdir(parents=True)
    (only_nested / "sub" / "pkg-0.1.0-py3-none-any.whl").write_bytes(b"PK\x03\x04nested")
    with pytest.raises(ValueError, match="does not recurse"):
        ca.validate_wheelhouse_dir(only_nested)
    with pytest.raises(ValueError, match="does not recurse"):
        harbor_job.wheelhouse_digest(str(only_nested))

    # Case B: top-level wheel PLUS a nested subdirectory wheel (would be silently ignored by pip)
    mixed = tmp_path / "mixed"
    (mixed / "sub").mkdir(parents=True)
    (mixed / "top-0.1.0-py3-none-any.whl").write_bytes(b"PK\x03\x04top")
    (mixed / "sub" / "dep-0.1.0-py3-none-any.whl").write_bytes(b"PK\x03\x04dep")
    with pytest.raises(ValueError, match="does not recurse"):
        ca.validate_wheelhouse_dir(mixed)

    # Case C: Sandbox verification script also rejects any nested directory inside /etc/cap-byo-agent/wheelhouse
    script = ca._sandbox_wheelhouse_verify_script(str(mixed), "a" * 64)
    proc = subprocess.run([sys.executable, "-I", "-c", script], capture_output=True, text=True)
    assert proc.returncode != 0 and "WHEELHOUSE_NESTED_DIR" in proc.stderr

    # Case D: plan_arm refuses a nested wheelhouse fail-closed
    _, lock, _ = _make_wheelhouse(tmp_path)
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir(exist_ok=True)
    (cfg_dir / "driver.py").write_text("print('ok')\n", encoding="utf-8")
    a = _make_plan_args(tmp_path, str(only_nested), lock, cfg_dir)
    arm = SimpleNamespace(
        name="current",
        run_id=f"job-nested-{tmp_path.name}",
        model="anthropic/c.cap_gateway.coding_opus",
        variant="study:nested",
        agent="command",
        command_argv_json=a.command_argv_json,
        command_setup_requirements=str(lock),
        command_pip_find_links=str(only_nested),
        command_config_dir=str(cfg_dir),
        command_env_allowlist=(),
        subagents_dir="",
        instructions_file="",
        claude_dropins_dir="",
    )
    with pytest.raises(ValueError, match="does not recurse"):
        harbor_job.plan_arm(
            a, arm, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
        )


def test_plan_arm_quotes_all_decimal_wheelhouse_digest_and_detects_mid_staging_toctou(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """Pins all-decimal digest round-trip through real plan_arm + parse_kwargs and mid-staging TOCTOU detection."""
    wh, lock, _ = _make_wheelhouse(tmp_path)
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir()
    (cfg_dir / "driver.py").write_text("print('ok')\n", encoding="utf-8")

    # 1. WH-M1: real plan_arm -> plan.cmd -> harbor.cli.utils.parse_kwargs -> CapCommandOptions with an all-decimal 64-digit digest
    all_digits = "1" * 64
    real_validate = ca.validate_wheelhouse_dir

    def _decimal_digest_validate(wheelhouse_dir: Path):
        entries, _ = real_validate(wheelhouse_dir)
        return entries, all_digits

    monkeypatch.setattr(ca, "validate_wheelhouse_dir", _decimal_digest_validate)
    a1 = _make_plan_args(tmp_path, str(wh), lock, cfg_dir)
    arm1 = SimpleNamespace(
        name="current",
        run_id=f"job-whm1-{uuid.uuid4().hex[:8]}",
        model="anthropic/c.cap_gateway.coding_opus",
        variant="study:whm1",
        agent="command",
        command_argv_json=a1.command_argv_json,
        command_setup_requirements=str(lock),
        command_pip_find_links=str(wh),
        command_config_dir=str(cfg_dir),
        command_env_allowlist=(),
        subagents_dir="",
        instructions_file="",
        claude_dropins_dir="",
    )
    plan1 = harbor_job.plan_arm(
        a1, arm1, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
    )
    try:
        cli_ak = [plan1.cmd[i + 1] for i in range(len(plan1.cmd) - 1) if plan1.cmd[i] == "--ak"]
        parsed = harbor_parse_kwargs(cli_ak)
        assert isinstance(parsed["wheelhouse_digest"], str), f"unquoted decimal digest decoded to {type(parsed['wheelhouse_digest'])}"
        assert parsed["wheelhouse_digest"] == all_digits
        opts = ca.CapCommandOptions.model_validate(parsed)
        assert opts.wheelhouse_digest == all_digits
    finally:
        shutil.rmtree(plan1.local_out, ignore_errors=True)
        if plan1.wheelhouse_snapshot is not None:
            shutil.rmtree(plan1.wheelhouse_snapshot, ignore_errors=True)

    # 2. WH-M3: mutating a wheel during plan_arm's copy triggers snap_digest != src_digest fail-closed ValueError
    monkeypatch.setattr(ca, "validate_wheelhouse_dir", real_validate)
    real_copy2 = harbor_job.shutil.copy2

    def _tampering_copy2(src, dst, *args, **kwargs):
        out = real_copy2(src, dst, *args, **kwargs)
        if str(dst).endswith(".whl"):
            Path(dst).write_bytes(Path(dst).read_bytes() + b"X")
        return out

    monkeypatch.setattr(harbor_job.shutil, "copy2", _tampering_copy2)
    toctou_run_id = f"job-whm3-{uuid.uuid4().hex[:8]}"
    a2 = _make_plan_args(tmp_path, str(wh), lock, cfg_dir)
    arm2 = SimpleNamespace(
        name="current",
        run_id=toctou_run_id,
        model="anthropic/c.cap_gateway.coding_opus",
        variant="study:whm3",
        agent="command",
        command_argv_json=a2.command_argv_json,
        command_setup_requirements=str(lock),
        command_pip_find_links=str(wh),
        command_config_dir=str(cfg_dir),
        command_env_allowlist=(),
        subagents_dir="",
        instructions_file="",
        claude_dropins_dir="",
    )
    before_snaps = set(harbor_job.BYO_WHEELHOUSE_STAGING_ROOT.iterdir()) if harbor_job.BYO_WHEELHOUSE_STAGING_ROOT.exists() else set()
    try:
        with pytest.raises(ValueError, match="wheelhouse changed during staging"):
            harbor_job.plan_arm(
                a2, arm2, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
            )
        after_snaps = set(harbor_job.BYO_WHEELHOUSE_STAGING_ROOT.iterdir()) if harbor_job.BYO_WHEELHOUSE_STAGING_ROOT.exists() else set()
        assert after_snaps - before_snaps == set()
    finally:
        shutil.rmtree(Path("/tmp/harbor-jobs") / toctou_run_id, ignore_errors=True)
        if harbor_job.BYO_WHEELHOUSE_STAGING_ROOT.exists():
            for p in set(harbor_job.BYO_WHEELHOUSE_STAGING_ROOT.iterdir()) - before_snaps:
                shutil.rmtree(p, ignore_errors=True)


def test_main_cleans_wheelhouse_snapshots_on_success_failure_partial_plan_and_preserves_concurrent_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """Regression for BYO wheelhouse snapshot staging and outer finally cleanup:
    1. Normal run: mkdtemp snapshot exists during run_arm & build_arm_provenance_labels, removed in outer finally.
    2. Failing run (run_arm raises): snapshot still removed in outer finally.
    3. Partial plan construction (2-arm run where arm #1 stages and arm #2 fails; plus single-arm failure after staging):
       all already-staged snapshots are removed.
    4. Collision-proof & concurrent isolation: mkdtemp creates distinct dirs even on identical run_id, and cleanup deletes
       ONLY dirs created by THIS run (a concurrent run's snapshot dir survives untouched)."""
    wh, lock, expected_digest = _make_wheelhouse(tmp_path)
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir()
    (cfg_dir / "driver.py").write_text("print('ok')\n", encoding="utf-8")
    dev_settings = tmp_path / "dev-settings"
    dev_settings.mkdir()
    (dev_settings / "50-cap-gateway.json").write_text('{"apiKeyHelper": "echo tok"}\n', encoding="utf-8")
    task_dir = tmp_path / "task"
    task_dir.mkdir()
    (task_dir / "task.toml").write_text('[task]\nname = "demo"\n', encoding="utf-8")
    vol_dir = tmp_path / "vol"
    vol_dir.mkdir()
    code_dir = Path(__file__).resolve().parents[1]

    class _FakeWS:
        def __init__(self, config=None):
            self.config = SimpleNamespace(
                host="https://ws.example",
                authenticate=lambda: {"Authorization": "Bearer fake-tok"},
            )
            self.secrets_uc = SimpleNamespace(
                get_secret=lambda name, include_value=True: SimpleNamespace(effective_value="fake-trial-secret")
            )
            self.current_user = SimpleNamespace(me=lambda: SimpleNamespace(user_name="trial-sp"))

    monkeypatch.setattr(harbor_job, "WorkspaceClient", _FakeWS)
    monkeypatch.setattr(harbor_job, "Config", lambda **kw: SimpleNamespace(**kw))
    monkeypatch.setattr(harbor_job, "resolve_configured_routing", lambda *a, **k: {})

    def _base_argv(run_id: str, *, extra: list[str] | None = None) -> list[str]:
        return [
            "--code-dir", str(code_dir),
            "--task-path", str(task_dir),
            "--agent", "command",
            "--model", "anthropic/c.cap_gateway.coding_opus",
            "--attempts", "1",
            "--n-concurrent", "1",
            "--trial-secret", "c.cap_secrets.cap_trial_oauth",
            "--trial-client-id", "trial-sp",
            "--developer-settings", str(dev_settings),
            "--command-argv-json", '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
            "--command-setup-requirements", str(lock),
            "--command-pip-find-links", str(wh),
            "--command-config-dir", str(cfg_dir),
            "--run-id", run_id,
            "--volume", str(vol_dir),
            "--kit-commit", "a" * 40,
            *(extra or []),
        ]

    # Pre-create a concurrent run's snapshot dir under BYO_WHEELHOUSE_STAGING_ROOT: MUST survive every test case below!
    harbor_job.BYO_WHEELHOUSE_STAGING_ROOT.mkdir(parents=True, exist_ok=True)
    ok_run_id = f"job-wh-clean-ok-{uuid.uuid4().hex[:8]}"
    concurrent_dir = harbor_job.BYO_WHEELHOUSE_STAGING_ROOT / f"{ok_run_id}-other-concurrent"
    concurrent_dir.mkdir(parents=True, exist_ok=True)
    concurrent_marker = concurrent_dir / "keep_me-0.1.0-py3-none-any.whl"
    concurrent_marker.write_bytes(b"other-run-wheel")

    try:
        # Case A: Normal run with results recording + concurrent run dir surviving untouched
        seen: dict[str, object] = {}

        def _fake_run_arm_ok(plan, a, env, secrets, model_mismatches):
            seen["snap_during_run"] = plan.wheelhouse_snapshot is not None and plan.wheelhouse_snapshot.is_dir()
            seen["snap_path"] = plan.wheelhouse_snapshot
            return harbor_job.ArmOutcome(returncode=0, resumed=0, mismatches=[], error="")

        real_build_prov = harbor_job.build_arm_provenance_labels

        def _spy_build_prov(a, plan, digest_fn):
            seen["snap_during_prov"] = plan.wheelhouse_snapshot is not None and plan.wheelhouse_snapshot.is_dir()
            labels = real_build_prov(a, plan, digest_fn)
            seen["prov_digest"] = labels.get("byo_wheelhouse_digest")
            return labels

        fake_spark_mod = SimpleNamespace(
            SparkSession=SimpleNamespace(builder=SimpleNamespace(getOrCreate=lambda: SimpleNamespace()))
        )
        monkeypatch.setitem(sys.modules, "pyspark", SimpleNamespace(sql=fake_spark_mod))
        monkeypatch.setitem(sys.modules, "pyspark.sql", fake_spark_mod)
        monkeypatch.setattr(harbor_job, "run_arm", _fake_run_arm_ok)
        monkeypatch.setattr(harbor_job, "build_arm_provenance_labels", _spy_build_prov)
        monkeypatch.setattr(results, "trial_rows", lambda *a, **k: [{"trial_id": "t1"}])
        monkeypatch.setattr(results, "append", lambda *a, **k: 1)

        try:
            rc = harbor_job.main(_base_argv(ok_run_id, extra=["--results-table", "c.cap_evals.harbor_trials"]))
            assert rc == 0
            assert seen["snap_during_run"] is True
            assert seen["snap_during_prov"] is True
            assert seen["prov_digest"] == expected_digest
            snap_path = seen["snap_path"]
            assert isinstance(snap_path, Path)
            assert snap_path != concurrent_dir
            assert snap_path.parent == harbor_job.BYO_WHEELHOUSE_STAGING_ROOT
            assert not snap_path.exists()
            # Concurrent run's snapshot dir survived untouched!
            assert concurrent_marker.is_file() and concurrent_marker.read_bytes() == b"other-run-wheel"
        finally:
            shutil.rmtree(Path("/tmp/harbor-jobs") / ok_run_id, ignore_errors=True)

        # Case B: Failing run (run_arm raises) — outer finally STILL removes ONLY this run's snapshot!
        fail_run_id = f"job-wh-clean-fail-{uuid.uuid4().hex[:8]}"
        fail_seen: dict[str, object] = {}

        def _fake_run_arm_fail(plan, a, env, secrets, model_mismatches):
            fail_seen["snap_path"] = plan.wheelhouse_snapshot
            fail_seen["snap_during_run"] = plan.wheelhouse_snapshot is not None and plan.wheelhouse_snapshot.is_dir()
            raise RuntimeError("simulated sandbox crash")

        monkeypatch.setattr(harbor_job, "run_arm", _fake_run_arm_fail)
        try:
            with pytest.raises(RuntimeError, match="simulated sandbox crash"):
                harbor_job.main(_base_argv(fail_run_id))
            assert fail_seen["snap_during_run"] is True
            assert isinstance(fail_seen["snap_path"], Path) and not fail_seen["snap_path"].exists()
            assert concurrent_marker.is_file()
        finally:
            shutil.rmtree(Path("/tmp/harbor-jobs") / fail_run_id, ignore_errors=True)

        # Case C1: Partial 2-arm plan construction — arm #1 stages its wheelhouse, arm #2 fails validation in plan_arm ->
        # arm #1's staged snapshot is STILL cleaned up!
        partial_run_id = f"job-wh-partial-{uuid.uuid4().hex[:8]}"
        staged_arm1: list[Path] = []
        real_plan_arm = harbor_job.plan_arm

        def _spy_plan_arm(*args, **kwargs):
            pl = real_plan_arm(*args, **kwargs)
            if pl.wheelhouse_snapshot is not None:
                staged_arm1.append(pl.wheelhouse_snapshot)
            return pl

        monkeypatch.setattr(harbor_job, "plan_arm", _spy_plan_arm)
        bad_arms_json = json.dumps([
            {
                "name": "broken-cand",
                "agent": "command",
                "variant": "study:broken",
                "command_argv_json": '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
                "command_setup_requirements": str(lock),
                "command_pip_find_links": str(tmp_path / "does-not-exist-wh"),
                "command_config_dir": str(cfg_dir),
            },
        ])
        try:
            with pytest.raises(ValueError, match="wheelhouse directory does not exist"):
                harbor_job.main(_base_argv(partial_run_id, extra=["--arms", bad_arms_json]))
            assert len(staged_arm1) == 1
            assert not staged_arm1[0].exists(), f"leaked arm #1 snapshot after arm #2 plan failure: {staged_arm1[0]}"
            assert concurrent_marker.is_file()
        finally:
            shutil.rmtree(Path("/tmp/harbor-jobs") / f"{partial_run_id}-current", ignore_errors=True)
            shutil.rmtree(Path("/tmp/harbor-jobs") / f"{partial_run_id}-broken-cand", ignore_errors=True)

        # Case C2: Single-arm plan_arm fails AFTER staging wheelhouse (bad command_config_dir) -> snapshot cleaned immediately!
        monkeypatch.setattr(harbor_job, "plan_arm", real_plan_arm)
        late_fail_id = f"job-wh-latefail-{uuid.uuid4().hex[:8]}"
        a_late = _make_plan_args(tmp_path, str(wh), lock, tmp_path / "missing-cfg")
        arm_late = SimpleNamespace(
            name="current",
            run_id=late_fail_id,
            model="anthropic/c.cap_gateway.coding_opus",
            variant="study:late",
            agent="command",
            command_argv_json=a_late.command_argv_json,
            command_setup_requirements=str(lock),
            command_pip_find_links=str(wh),
            command_config_dir=str(tmp_path / "missing-cfg"),
            command_env_allowlist=(),
            subagents_dir="",
            instructions_file="",
            claude_dropins_dir="",
        )
        before_late = set(harbor_job.BYO_WHEELHOUSE_STAGING_ROOT.iterdir())
        try:
            with pytest.raises(ValueError, match="config_dir does not exist"):
                harbor_job.plan_arm(
                    a_late, arm_late, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
                )
            assert set(harbor_job.BYO_WHEELHOUSE_STAGING_ROOT.iterdir()) - before_late == set()
        finally:
            shutil.rmtree(Path("/tmp/harbor-jobs") / late_fail_id, ignore_errors=True)
            for p in set(harbor_job.BYO_WHEELHOUSE_STAGING_ROOT.iterdir()) - before_late:
                shutil.rmtree(p, ignore_errors=True)

        # Case C3 (d): KeyboardInterrupt after mkdtemp inside plan_arm() -> BaseException handler deletes wh_snap and re-raises KeyboardInterrupt!
        ki_id = f"job-wh-ki-{uuid.uuid4().hex[:8]}"
        a_ki = _make_plan_args(tmp_path, str(wh), lock, cfg_dir)
        arm_ki = SimpleNamespace(
            name="current",
            run_id=ki_id,
            model="anthropic/c.cap_gateway.coding_opus",
            variant="study:ki",
            agent="command",
            command_argv_json=a_ki.command_argv_json,
            command_setup_requirements=str(lock),
            command_pip_find_links=str(wh),
            command_config_dir=str(cfg_dir),
            command_env_allowlist=(),
            subagents_dir="",
            instructions_file="",
            claude_dropins_dir="",
        )
        created_ki_snaps: list[Path] = []
        real_mkdtemp = harbor_job.tempfile.mkdtemp
        real_validate_cfg = ca.validate_config_dir

        def _spy_mkdtemp(*args, **kwargs):
            d = real_mkdtemp(*args, **kwargs)
            created_ki_snaps.append(Path(d))
            return d

        def _raise_ki_after_stage(_cfg_src):
            raise KeyboardInterrupt("simulated interrupt after wheelhouse staging")

        monkeypatch.setattr(harbor_job.tempfile, "mkdtemp", _spy_mkdtemp)
        monkeypatch.setattr(ca, "validate_config_dir", _raise_ki_after_stage)
        try:
            with pytest.raises(KeyboardInterrupt, match="simulated interrupt"):
                harbor_job.plan_arm(
                    a_ki, arm_ki, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
                )
            assert len(created_ki_snaps) == 1
            assert created_ki_snaps[0].name.startswith("byo-wheelhouse-")
            assert not created_ki_snaps[0].exists(), "KeyboardInterrupt must still delete the staged wheelhouse snapshot"
            assert concurrent_marker.is_file()
        finally:
            monkeypatch.setattr(harbor_job.tempfile, "mkdtemp", real_mkdtemp)
            monkeypatch.setattr(ca, "validate_config_dir", real_validate_cfg)
            shutil.rmtree(Path("/tmp/harbor-jobs") / ki_id, ignore_errors=True)
            for p in created_ki_snaps:
                shutil.rmtree(p, ignore_errors=True)

        # Case C4: path-traversal run_id ("../verif-esc") CANNOT escape BYO_WHEELHOUSE_STAGING_ROOT (fixed prefix="byo-wheelhouse-")
        esc_id = f"../verif-esc-{uuid.uuid4().hex[:8]}"
        a_esc = _make_plan_args(tmp_path, str(wh), lock, cfg_dir)
        arm_esc = SimpleNamespace(
            name="current",
            run_id=esc_id,
            model="anthropic/c.cap_gateway.coding_opus",
            variant="study:esc",
            agent="command",
            command_argv_json=a_esc.command_argv_json,
            command_setup_requirements=str(lock),
            command_pip_find_links=str(wh),
            command_config_dir=str(cfg_dir),
            command_env_allowlist=(),
            subagents_dir="",
            instructions_file="",
            claude_dropins_dir="",
        )
        p_esc = harbor_job.plan_arm(
            a_esc, arm_esc, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
        )
        try:
            assert p_esc.wheelhouse_snapshot is not None
            assert p_esc.wheelhouse_snapshot.resolve().parent == harbor_job.BYO_WHEELHOUSE_STAGING_ROOT.resolve()
            assert p_esc.wheelhouse_snapshot.name.startswith("byo-wheelhouse-")
            assert not list(Path("/tmp").glob("verif-esc-*-*")), "mkdtemp must not escape BYO_WHEELHOUSE_STAGING_ROOT"
            assert not [w for p in Path("/tmp").glob("verif-esc-*") for w in p.rglob("*.whl")]
        finally:
            harbor_job.cleanup_wheelhouse_snapshots([p_esc])
            shutil.rmtree(p_esc.local_out, ignore_errors=True)

        # Case D: Collision-proof mkdtemp — two plans with the SAME run_id get two distinct 0700 snapshot dirs without colliding!
        dup_id = f"job-wh-dup-{uuid.uuid4().hex[:8]}"
        a_dup = _make_plan_args(tmp_path, str(wh), lock, cfg_dir)
        arm_dup = SimpleNamespace(
            name="current",
            run_id=dup_id,
            model="anthropic/c.cap_gateway.coding_opus",
            variant="study:dup",
            agent="command",
            command_argv_json=a_dup.command_argv_json,
            command_setup_requirements=str(lock),
            command_pip_find_links=str(wh),
            command_config_dir=str(cfg_dir),
            command_env_allowlist=(),
            subagents_dir="",
            instructions_file="",
            claude_dropins_dir="",
        )
        p1 = harbor_job.plan_arm(
            a_dup, arm_dup, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
        )
        p2 = harbor_job.plan_arm(
            a_dup, arm_dup, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
        )
        try:
            assert p1.wheelhouse_snapshot is not None and p2.wheelhouse_snapshot is not None
            assert p1.wheelhouse_snapshot != p2.wheelhouse_snapshot
            assert p1.wheelhouse_snapshot.is_dir() and p2.wheelhouse_snapshot.is_dir()
            # Cleaning p1 leaves p2 AND concurrent_dir intact
            assert harbor_job.cleanup_wheelhouse_snapshots([p1]) == 1
            assert not p1.wheelhouse_snapshot.exists()
            assert p2.wheelhouse_snapshot.is_dir()
            assert concurrent_marker.is_file()
        finally:
            harbor_job.cleanup_wheelhouse_snapshots([p1, p2])
            shutil.rmtree(Path("/tmp/harbor-jobs") / dup_id, ignore_errors=True)
    finally:
        shutil.rmtree(concurrent_dir, ignore_errors=True)


def test_wheelhouse_snapshot_cleanup_surfaces_failed_deletions_without_false_success(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
):
    """Regression for BYO wheelhouse snapshot cleanup failure handling:
    - (a) Cleanup failure with NO original exception fails closed (raises RuntimeError).
    - (b) Original exception PLUS cleanup failure keeps the original exception primary and prints a visible WARNING to stderr
      (tested for both plan_arm() rollback and main() outer finally)."""
    wh, lock, _ = _make_wheelhouse(tmp_path)
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir()
    (cfg_dir / "driver.py").write_text("print('ok')\n", encoding="utf-8")

    # 1. cleanup_wheelhouse_snapshots: p1 fails with PermissionError, p2 STILL gets deleted, then RuntimeError raised
    snap1 = tmp_path / "snap-1"
    snap2 = tmp_path / "snap-2"
    snap1.mkdir()
    snap2.mkdir()
    (snap1 / "a.whl").write_bytes(b"a")
    (snap2 / "b.whl").write_bytes(b"b")
    p1 = SimpleNamespace(wheelhouse_snapshot=snap1)
    p2 = SimpleNamespace(wheelhouse_snapshot=snap2)
    real_rmtree = harbor_job.shutil.rmtree

    def _fail_on_snap1(path, *args, **kwargs):
        if Path(path) == snap1:
            if kwargs.get("ignore_errors"):
                return None
            raise PermissionError("simulated permission denied")
        return real_rmtree(path, *args, **kwargs)

    monkeypatch.setattr(harbor_job.shutil, "rmtree", _fail_on_snap1)
    with pytest.raises(RuntimeError, match="failed to clean up BYO wheelhouse snapshot.*simulated permission denied"):
        harbor_job.cleanup_wheelhouse_snapshots([p1, p2])
    assert snap1.exists()
    assert not snap2.exists(), "cleanup must still attempt and delete remaining owned snapshots after an earlier failure"

    # 2. cleanup_wheelhouse_snapshots: silent no-op rmtree (dir still exists) is caught by post-delete verification
    monkeypatch.setattr(harbor_job.shutil, "rmtree", lambda path, *a, **k: None)
    with pytest.raises(RuntimeError, match="still exists after rmtree"):
        harbor_job.cleanup_wheelhouse_snapshots([p1])
    monkeypatch.setattr(harbor_job.shutil, "rmtree", real_rmtree)
    real_rmtree(snap1)

    # 3. (b) plan_arm() rollback with cleanup error: original ValueError stays primary and WARNING is printed to stderr
    late_fail_id = f"job-wh-cleanerr-{uuid.uuid4().hex[:8]}"
    a_late = _make_plan_args(tmp_path, str(wh), lock, tmp_path / "missing-cfg")
    arm_late = SimpleNamespace(
        name="current",
        run_id=late_fail_id,
        model="anthropic/c.cap_gateway.coding_opus",
        variant="study:cleanerr",
        agent="command",
        command_argv_json=a_late.command_argv_json,
        command_setup_requirements=str(lock),
        command_pip_find_links=str(wh),
        command_config_dir=str(tmp_path / "missing-cfg"),
        command_env_allowlist=(),
        subagents_dir="",
        instructions_file="",
        claude_dropins_dir="",
    )
    created_snaps: list[Path] = []
    real_mkdtemp = harbor_job.tempfile.mkdtemp

    def _track_mkdtemp(*args, **kwargs):
        d = real_mkdtemp(*args, **kwargs)
        created_snaps.append(Path(d))
        return d

    def _deny_wh_rmtree(path, *args, **kwargs):
        if Path(path).parent == harbor_job.BYO_WHEELHOUSE_STAGING_ROOT:
            if kwargs.get("ignore_errors"):
                return None
            raise PermissionError("cleanup-denied")
        return real_rmtree(path, *args, **kwargs)

    monkeypatch.setattr(harbor_job.tempfile, "mkdtemp", _track_mkdtemp)
    monkeypatch.setattr(harbor_job.shutil, "rmtree", _deny_wh_rmtree)
    capsys.readouterr()
    try:
        with pytest.raises(ValueError, match="config_dir does not exist"):
            harbor_job.plan_arm(
                a_late, arm_late, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
            )
        err = capsys.readouterr().err
        assert "WARNING:" in err and "failed to clean up BYO wheelhouse snapshot" in err and "cleanup-denied" in err
    finally:
        monkeypatch.setattr(harbor_job.shutil, "rmtree", real_rmtree)
        real_rmtree(Path("/tmp/harbor-jobs") / late_fail_id, ignore_errors=True)
        for p in created_snaps:
            real_rmtree(p, ignore_errors=True)
        created_snaps.clear()

    # 3b. (b) plan_arm() KeyboardInterrupt + cleanup error: KeyboardInterrupt stays KeyboardInterrupt and WARNING printed
    ki_err_id = f"job-wh-kierr-{uuid.uuid4().hex[:8]}"
    a_ki_err = _make_plan_args(tmp_path, str(wh), lock, cfg_dir)
    arm_ki_err = SimpleNamespace(
        name="current",
        run_id=ki_err_id,
        model="anthropic/c.cap_gateway.coding_opus",
        variant="study:kierr",
        agent="command",
        command_argv_json=a_ki_err.command_argv_json,
        command_setup_requirements=str(lock),
        command_pip_find_links=str(wh),
        command_config_dir=str(cfg_dir),
        command_env_allowlist=(),
        subagents_dir="",
        instructions_file="",
        claude_dropins_dir="",
    )
    real_validate_cfg = ca.validate_config_dir
    monkeypatch.setattr(ca, "validate_config_dir", lambda _p: (_ for _ in ()).throw(KeyboardInterrupt("ctrl-c-primary")))
    monkeypatch.setattr(harbor_job.shutil, "rmtree", _deny_wh_rmtree)
    capsys.readouterr()
    try:
        with pytest.raises(KeyboardInterrupt, match="ctrl-c-primary"):
            harbor_job.plan_arm(
                a_ki_err, arm_ki_err, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
            )
        err = capsys.readouterr().err
        assert "WARNING:" in err and "failed to clean up BYO wheelhouse snapshot" in err and "cleanup-denied" in err
    finally:
        monkeypatch.setattr(ca, "validate_config_dir", real_validate_cfg)
        monkeypatch.setattr(harbor_job.shutil, "rmtree", real_rmtree)
        real_rmtree(Path("/tmp/harbor-jobs") / ki_err_id, ignore_errors=True)
        for p in created_snaps:
            real_rmtree(p, ignore_errors=True)
        created_snaps.clear()

    # 4. main() outer finally: (a) cleanup failure with NO original exception fails closed (raises RuntimeError);
    # (b) original exception PLUS cleanup failure keeps the original exception primary and prints WARNING to stderr!
    dev_settings = tmp_path / "dev-settings"
    dev_settings.mkdir(exist_ok=True)
    (dev_settings / "50-cap-gateway.json").write_text('{"apiKeyHelper": "echo tok"}\n', encoding="utf-8")
    task_dir = tmp_path / "task"
    task_dir.mkdir()
    (task_dir / "task.toml").write_text('[task]\nname = "demo"\n', encoding="utf-8")
    vol_dir = tmp_path / "vol"
    vol_dir.mkdir()

    class _FakeWS:
        def __init__(self, config=None):
            self.config = SimpleNamespace(
                host="https://ws.example",
                authenticate=lambda: {"Authorization": "Bearer fake-tok"},
            )
            self.secrets_uc = SimpleNamespace(
                get_secret=lambda name, include_value=True: SimpleNamespace(effective_value="fake-trial-secret")
            )
            self.current_user = SimpleNamespace(me=lambda: SimpleNamespace(user_name="trial-sp"))

    monkeypatch.setattr(harbor_job, "WorkspaceClient", _FakeWS)
    monkeypatch.setattr(harbor_job, "Config", lambda **kw: SimpleNamespace(**kw))
    monkeypatch.setattr(harbor_job, "resolve_configured_routing", lambda *a, **k: {})

    def _main_argv(run_id: str) -> list[str]:
        return [
            "--code-dir", str(Path(__file__).resolve().parents[1]),
            "--task-path", str(task_dir),
            "--agent", "command",
            "--model", "anthropic/c.cap_gateway.coding_opus",
            "--attempts", "1",
            "--n-concurrent", "1",
            "--trial-secret", "c.cap_secrets.cap_trial_oauth",
            "--trial-client-id", "trial-sp",
            "--developer-settings", str(dev_settings),
            "--command-argv-json", '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
            "--command-setup-requirements", str(lock),
            "--command-pip-find-links", str(wh),
            "--command-config-dir", str(cfg_dir),
            "--run-id", run_id,
            "--volume", str(vol_dir),
            "--kit-commit", "a" * 40,
        ]

    # (a) Otherwise-succeeding run + cleanup failure -> fails closed with RuntimeError
    monkeypatch.setattr(
        harbor_job,
        "run_arm",
        lambda plan, a, env, secrets, mm: harbor_job.ArmOutcome(returncode=0, resumed=0, mismatches=[], error=""),
    )
    monkeypatch.setattr(harbor_job.shutil, "rmtree", _deny_wh_rmtree)
    main_ok_id = f"job-wh-mainerr-ok-{uuid.uuid4().hex[:8]}"
    try:
        with pytest.raises(RuntimeError, match="failed to clean up BYO wheelhouse snapshot.*cleanup-denied"):
            harbor_job.main(_main_argv(main_ok_id))
    finally:
        monkeypatch.setattr(harbor_job.shutil, "rmtree", real_rmtree)
        real_rmtree(Path("/tmp/harbor-jobs") / main_ok_id, ignore_errors=True)
        for p in created_snaps:
            real_rmtree(p, ignore_errors=True)
        created_snaps.clear()

    # (b) Failing run (original ValueError/RuntimeError) + cleanup failure -> original exception stays primary, WARNING visible!
    def _boom_run_arm(*args, **kwargs):
        raise ValueError("original-primary-failure")

    monkeypatch.setattr(harbor_job, "run_arm", _boom_run_arm)
    monkeypatch.setattr(harbor_job.shutil, "rmtree", _deny_wh_rmtree)
    capsys.readouterr()
    main_fail_id = f"job-wh-mainerr-fail-{uuid.uuid4().hex[:8]}"
    try:
        with pytest.raises(ValueError, match="original-primary-failure"):
            harbor_job.main(_main_argv(main_fail_id))
        err = capsys.readouterr().err
        assert "WARNING:" in err and "failed to clean up BYO wheelhouse snapshot" in err and "cleanup-denied" in err
    finally:
        monkeypatch.setattr(harbor_job.tempfile, "mkdtemp", real_mkdtemp)
        monkeypatch.setattr(harbor_job.shutil, "rmtree", real_rmtree)
        real_rmtree(Path("/tmp/harbor-jobs") / main_fail_id, ignore_errors=True)
        for p in created_snaps:
            real_rmtree(p, ignore_errors=True)
        created_snaps.clear()


def test_study_config_volume_grants_keep_cap_trial_out():
    """Verify cap-trial stays off study_config: wheelhouse transfer removes any need to expand volume grants."""
    repo_root = Path(__file__).resolve().parents[3]
    tf = (repo_root / "infra/terraform/workspace/eval_results.tf").read_text(encoding="utf-8")
    grant_blocks = [
        (m.group(1), m.group(2))
        for m in re.finditer(r'resource "databricks_grant" "([^"]+)"\s*\{(.*?)\n\}', tf, re.S)
        if "cap_evals.study_config" in m.group(2)
    ]
    names = sorted(name for name, _ in grant_blocks)
    assert names == ["study_config_approvers", "study_config_eval"]
    for _, block in grant_blocks:
        assert "trial" not in block.lower()
