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


def test_trial_settings_strip_client_telemetry_and_otel_keys_for_147():
    developer = {
        "apiKeyHelper": "ug auth-token",
        "model": "cat.cap_gateway.coding_default",
        "otelHeadersHelper": "ug otel-headers --host https://ws.example",
        "permissions": {"deny": ["WebFetch"]},
        "env": {
            "ANTHROPIC_BASE_URL": "https://ws.example/ai-gateway/anthropic",
            "KEEP_ME": "1",
            "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
            "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
            "CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS": "900000",
            "CLAUDE_CODE_PROPAGATE_TRACEPARENT": "1",
            "OTEL_TRACES_EXPORTER": "otlp",
            "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL": "http/protobuf",
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "https://ws.example/ai-gateway/otel/v1/traces",
            "OTEL_LOG_USER_PROMPTS": "1",
        },
    }
    trial = harbor_job.trial_settings(developer, SANDBOX_TOKEN_COMMAND)
    assert "otelHeadersHelper" not in trial
    assert "model" not in trial
    assert trial["apiKeyHelper"] == SANDBOX_TOKEN_COMMAND
    assert trial["permissions"] == developer["permissions"]
    assert trial["env"] == {
        "ANTHROPIC_BASE_URL": "https://ws.example/ai-gateway/anthropic",
        "KEEP_ME": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    }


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
    # E11: 58-trial-model.json adds the run's model to availableModels (arrays concatenate across managed drop-ins)
    # and pins env ANTHROPIC_MODEL over the platform's managed default, without altering developers' 50-cap-gateway.json.
    out = harbor_job.write_trial_settings(DEV, tmp_path / "t", SANDBOX_TOKEN_COMMAND, model="c.cap_gateway.coding_fast")
    assert json.loads((out / "58-trial-model.json").read_text()) == {
        "availableModels": ["c.cap_gateway.coding_fast"],
        "env": {"ANTHROPIC_MODEL": "c.cap_gateway.coding_fast"},
    }
    assert sorted(f.name for f in out.glob("*.json"))[-1] == "58-trial-model.json"  # after every developer drop-in
    assert not (harbor_job.write_trial_settings(DEV, tmp_path / "u", SANDBOX_TOKEN_COMMAND) / "58-trial-model.json").exists()

    # Unlisted candidate model: allowed for this trial via 58-trial-model.json while 50-cap-gateway.json stays unchanged.
    cand = "c.cap_gateway.coding_candidate_unlisted"
    out_cand = harbor_job.write_trial_settings(DEV, tmp_path / "cand", SANDBOX_TOKEN_COMMAND, model=cand)
    assert json.loads((out_cand / "58-trial-model.json").read_text()) == {
        "availableModels": [cand],
        "env": {"ANTHROPIC_MODEL": cand},
    }
    dev_models = json.loads((DEV / "50-cap-gateway.json").read_text())["availableModels"]
    assert json.loads((out_cand / "50-cap-gateway.json").read_text())["availableModels"] == dev_models
    assert cand not in dev_models

    # Current arm with an already-listed model is unaffected beyond listing its own model in 58-trial-model.json.
    cur = dev_models[0]
    out_cur = harbor_job.write_trial_settings(DEV, tmp_path / "cur", SANDBOX_TOKEN_COMMAND, model=cur)
    assert json.loads((out_cur / "58-trial-model.json").read_text()) == {
        "availableModels": [cur],
        "env": {"ANTHROPIC_MODEL": cur},
    }
    assert json.loads((out_cur / "50-cap-gateway.json").read_text())["availableModels"] == dev_models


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


@pytest.mark.parametrize("extra", [["--agent", "codex"], ["--agent", "terminus-2"], ["--agent", "claude-code"]])
def test_harbor_job_refuses_before_touching_the_workspace(monkeypatch, extra):
    # terminus-2 is paused (would expose cap-eval's credential into the Sandbox); Claude Code needs developer drop-ins; Codex needs --codex-model-catalog.
    monkeypatch.setattr(sys, "argv", BASE + extra)
    monkeypatch.setattr(harbor_job, "WorkspaceClient", lambda *a, **k: pytest.fail("reached the workspace"))
    with pytest.raises(SystemExit) as e:
        harbor_job.main()
    assert e.value.code == 2


# All 141 environment variable names observed on a real Databricks Serverless environment v4 Job host
# (read-only keys-only dump from run 678504492275155, docs/evidence/mvp-harbor-scrubbed-env.md).
SERVERLESS_ENV4_KEYS = (
    "CHAUFFEUR_HEAP_SIZE", "CLASSPATH", "CLICOLOR", "CLICOLOR_FORCE", "CLUSTER_DB_HOME",
    "DATABRICKS_CLUSTER_LIBS_PYTHON_ROOT_DIR", "DATABRICKS_CLUSTER_LIBS_ROOT_DIR", "DATABRICKS_CPU_ARCH",
    "DATABRICKS_ENV_VERSION", "DATABRICKS_GANGLIA_ENABLED", "DATABRICKS_LIBS_NFS_ROOT_DIR",
    "DATABRICKS_LIBS_NFS_ROOT_PATH", "DATABRICKS_PIN_SPARK_TO_X86", "DATABRICKS_ROOT_VIRTUALENV_ENV",
    "DATABRICKS_RUNTIME_VERSION", "DATA_SECURITY_MODE", "DBLET", "DBLET_POD_IP", "DB_CONF", "DB_DRIVER_IP",
    "DB_HOME", "DB_INSTANCE_TYPE", "DB_IS_DRIVER", "DB_JVM_USE_AVX2", "DEFAULT_DATABRICKS_ROOT_VIRTUALENV_ENV",
    "DEPLOYMENT_MODE", "DISABLE_LOCAL_FILESYSTEM", "DISABLE_SPARK_MASTER_MONIT", "DNNL_DEFAULT_FPMATH_MODE",
    "DRIVER_PGID_FILE", "DRIVER_PID_FILE", "DRIVER_PROCESS_GROUP_ENABLED", "DRIVER_REPL_ID",
    "DRIVER_STARTUP_OBSERVABILITY_ENABLED", "ENABLE_APPCDS", "ENABLE_CLASSLOADING_LOGS",
    "ENABLE_COMMAND_OUTPUT_TRUNCATION", "ENABLE_DRIVER_DEVELOPER_MODE", "ENABLE_IPTABLES",
    "ENABLE_KEEPALIVE_COMMAND_CONTEXT", "ENABLE_REPL_LOGGING", "ENABLE_TRACEPARENT_REPL_PROPAGATION",
    "FORCE_COLOR", "GCP_ENV", "GIT_CONFIG_GLOBAL", "GIT_PAGER", "GRPC_GATEWAY_TOKEN", "HF_DATASETS_CACHE",
    "HIVE_HOME", "HOME", "HOSTNAME", "HOST_IP", "ICU_DATA", "INDEPENDENT_DRIVER_WARM_UP", "INSTALL_PROXY_CERTS",
    "IS_CLIENT_IMAGE", "IS_SERVERLESS", "IS_SPOT", "JAVA_HOME", "JAVA_OPTS", "JUPYTER_WIDGETS_ECHO",
    "KOALAS_USAGE_LOGGER", "LANG", "LANGUAGE", "LC_ALL", "LOGNAME", "LRU_CACHE_CAPACITY", "MLFLOW_CONDA_HOME",
    "MLFLOW_DEPLOYMENTS_TARGET", "MLFLOW_GATEWAY_URI", "MLFLOW_PYTHON_EXECUTABLE", "MLFLOW_TRACKING_URI",
    "MLFLOW_USE_DATABRICKS_SDK_MODEL_ARTIFACTS_REPO_FOR_UC", "MPLBACKEND", "NAMESPACE", "OLDPWD",
    "OMPI_MCA_btl_tcp_if_include", "OMP_PLACES", "OMP_PROC_BIND", "OPENSSL_FORCE_FIPS_MODE", "ORG_ID",
    "PAGER", "PATH", "PINNED_THREAD_MODE", "PIPELINE_UDS_CONNECT_MODE", "PIP_NO_INPUT", "POD_HOSTNAME",
    "POD_IP", "POD_NAME", "POD_NAMESPACE", "POD_UID", "PS1", "PWD", "PYARROW_IGNORE_TIMEZONE",
    "PYDEVD_DISABLE_FILE_VALIDATION", "PYDEVD_INTERRUPT_THREAD_TIMEOUT", "PYDEVD_USE_FRAME_EVAL", "PYENV_ROOT",
    "PYSPARK_GATEWAY_PORT", "PYSPARK_GATEWAY_SECRET", "PYSPARK_PYTHON", "PYTHONHASHSEED", "PYTHONPATH",
    "PYTHON_REPL_SAFE_CONFIG_MAP", "RAY_TMPDIR", "RUNTIME", "SCALA_VERSION", "SHELL", "SHLVL", "SIMBASPARKINI",
    "SPARK_CONF_DIR", "SPARK_CONNECT_MODE_ENABLED", "SPARK_DIST_CLASSPATH",
    "SPARK_DRIVER_CHECKPOINT_RESTORE_COMPATIBLE", "SPARK_ENV_LOADED", "SPARK_EXECUTOR_ATTRIBUTE_IS_SPOT",
    "SPARK_EXECUTOR_ATTRIBUTE_POD_NAME", "SPARK_HOME", "SPARK_LOCAL_DIRS", "SPARK_LOCAL_HOSTNAME",
    "SPARK_LOCAL_IP", "SPARK_PUBLIC_DNS", "SPARK_REMOTE", "SPARK_SCALA_VERSION", "SPARK_WARM_UP_CONF_JSON",
    "SPARK_WORKER_MEMORY", "SPARK_WORKER_PORT", "SUDO_COMMAND", "SUDO_GID", "SUDO_UID", "SUDO_USER", "TERM",
    "THP_MEM_ALLOC_ENABLE", "TZ", "UNP_INSTANCE_TYPE", "UNP_NODE_ID", "USER", "USERNAME", "VIRTUAL_ENV",
    "VIRTUAL_ENV_PROMPT", "_PIP_USE_IMPORTLIB_METADATA",
)


def test_build_harbor_env_scrubs_all_141_serverless_keys_and_secrets(tmp_path):
    import re

    host_env = {k: f"val-{k}" for k in SERVERLESS_ENV4_KEYS}
    host_env.update({
        "DATABRICKS_TOKEN": "dapi-super-secret",
        "CAP_TRIAL_CLIENT_SECRET": "trial-secret-in-parent",
        "OPENAI_API_KEY": "sk-super-secret",
        "ANTHROPIC_API_KEY": "sk-ant-secret",
        "AWS_SECRET_ACCESS_KEY": "aws-secret",
        "DB_PASSWORD": "pw",
        "MY_CREDENTIAL": "cred",
    })
    secret_file = tmp_path / "secret"
    env = harbor_job.build_harbor_env("https://ws.example", "app-trial", secret_file, "/opt/harbor", host_env=host_env)

    # Serverless tokens/secrets and caller secrets must never reach Harbor.
    for forbidden in ("GRPC_GATEWAY_TOKEN", "PYSPARK_GATEWAY_SECRET", "DATABRICKS_TOKEN", "CAP_TRIAL_CLIENT_SECRET",
                      "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY", "DB_PASSWORD", "MY_CREDENTIAL",
                      "SPARK_REMOTE", "MLFLOW_TRACKING_URI"):
        assert forbidden not in env
    sensitive = re.compile(r"(TOKEN|SECRET|PASSWORD|CREDENTIAL|KEY)", re.IGNORECASE)
    for k in env:
        if sensitive.search(k):
            assert k == "CAP_TRIAL_CLIENT_SECRET_FILE", f"unexpected sensitive env key passed to Harbor: {k}"
    # Every inherited key must come from HARBOR_ENV_ALLOWLIST, plus the explicit kit keys.
    expected_keys = (set(harbor_job.HARBOR_ENV_ALLOWLIST) & set(host_env)) | {
        "DATABRICKS_HOST", "CAP_TRIAL_CLIENT_ID", "CAP_TRIAL_CLIENT_SECRET_FILE",
        "HARBOR_TELEMETRY", "LITELLM_LOCAL_MODEL_COST_MAP", "ANTHROPIC_BASE_URL", "PYTHONPATH",
    }
    assert set(env) == expected_keys
    assert env["PYTHONPATH"] == f"/opt/harbor{harbor_job.os.pathsep}val-PYTHONPATH"
    assert env["CAP_TRIAL_CLIENT_SECRET_FILE"] == str(secret_file)


def test_resolve_env_vars_cannot_extract_secrets_from_scrubbed_harbor_env(monkeypatch, tmp_path):
    """Real Harbor resolve_env_vars against the scrubbed env cannot exfiltrate cap-trial or serverless secrets."""
    import os
    from harbor.utils.env import resolve_env_vars

    host_env = {k: f"val-{k}" for k in SERVERLESS_ENV4_KEYS}
    host_env.update({"DATABRICKS_TOKEN": "dapi-leak", "CAP_TRIAL_CLIENT_SECRET": "trial-leak", "OPENAI_API_KEY": "oa-leak"})
    scrubbed = harbor_job.build_harbor_env("https://ws.example", "app-trial", tmp_path / "secret", "/opt/harbor", host_env=host_env)
    monkeypatch.setattr(os, "environ", scrubbed)

    for var in ("CAP_TRIAL_CLIENT_SECRET", "GRPC_GATEWAY_TOKEN", "PYSPARK_GATEWAY_SECRET", "DATABRICKS_TOKEN", "OPENAI_API_KEY"):
        with pytest.raises(ValueError, match="not found in host environment"):
            resolve_env_vars({"EXFIL": f"${{{var}}}"})
        assert resolve_env_vars({"EXFIL": f"${{{var}:-}}"}) == {"EXFIL": ""}


def test_secret_file_permissions_location_and_cleanup_on_failure(monkeypatch, tmp_path):
    """Secret file is 0600 inside a 0700 dir outside /tmp/harbor-jobs/<run> and is deleted even when Harbor raises."""
    import os

    monkeypatch.setenv("GRPC_GATEWAY_TOKEN", "grpc-secret-value")
    monkeypatch.setenv("PYSPARK_GATEWAY_SECRET", "pyspark-secret-value")
    monkeypatch.setenv("DATABRICKS_TOKEN", "dapi-secret-value")
    monkeypatch.setenv("CAP_TRIAL_CLIENT_SECRET", "ambient-trial-secret")

    class FakeWS:
        def __init__(self, *_, **__):
            self.config = SimpleNamespace(host="https://ws.example/", authenticate=lambda: {"Authorization": "Bearer tok-eval"})
            self.secrets_uc = SimpleNamespace(get_secret=lambda name, include_value: SimpleNamespace(effective_value="real-trial-secret"))
            self.current_user = SimpleNamespace(me=lambda: SimpleNamespace(user_name="app-trial"))

    seen = {}

    def failing_run(cmd, env=None, cwd=None, **_):
        sf = Path(env["CAP_TRIAL_CLIENT_SECRET_FILE"])
        seen["env"] = dict(env)
        seen["sf"] = sf
        seen["dir"] = sf.parent
        assert sf.is_file() and not sf.is_symlink()
        assert (sf.stat().st_mode & 0o777) == 0o600
        assert (sf.parent.stat().st_mode & 0o777) == 0o700
        assert sf.read_text() == "real-trial-secret"
        assert not str(sf).startswith("/tmp/harbor-jobs/")
        raise RuntimeError("harbor exploded")

    run_id = f"job-scrub-fail-{os.getpid()}"
    vol = tmp_path / "vol"
    vol.mkdir()
    argv = ["harbor_job.py", "--suite", "suites/smoke.yaml", "--model", "anthropic/c.cap_gateway.coding_default",
            "--developer-settings", str(DEV), "--trial-secret", "c.s.cap_trial_oauth", "--trial-client-id", "app-trial",
            "--code-dir", str(REPO / "evals" / "harbor"), "--volume", str(vol), "--run-id", run_id]
    monkeypatch.setattr(sys, "argv", argv)
    monkeypatch.setattr(harbor_job, "WorkspaceClient", FakeWS)
    monkeypatch.setattr(harbor_job, "Config", lambda **k: SimpleNamespace(**k))
    monkeypatch.setattr(subprocess, "run", failing_run)
    try:
        with pytest.raises(RuntimeError, match="harbor exploded"):
            harbor_job.main()
    finally:
        harbor_job.shutil.rmtree(Path("/tmp/harbor-jobs") / run_id, ignore_errors=True)

    # Both file and its 0700 parent folder are deleted in finally even on exception.
    assert not seen["sf"].exists() and not seen["dir"].exists()
    # Zero secret values anywhere in Harbor's subprocess env.
    for secret in ("real-trial-secret", "tok-eval", "grpc-secret-value", "pyspark-secret-value", "dapi-secret-value", "ambient-trial-secret"):
        assert all(secret not in v for v in seen["env"].values())
    assert "CAP_TRIAL_CLIENT_SECRET" not in seen["env"]


def test_trial_client_reads_secret_file_and_fails_closed(monkeypatch, tmp_path):
    """databricks_sandbox.trial_client reads CAP_TRIAL_CLIENT_SECRET_FILE and refuses missing/empty/symlink/wide-mode files."""
    import cap_harbor.databricks_sandbox as dsb

    captured = {}

    def fake_ws(config=None, profile=None):
        captured["config"] = config
        captured["profile"] = profile
        return SimpleNamespace(config=config)

    monkeypatch.setattr(dsb, "WorkspaceClient", fake_ws)
    monkeypatch.setattr(dsb, "Config", lambda **k: SimpleNamespace(**k))
    monkeypatch.setenv("DATABRICKS_HOST", "https://ws.example")
    monkeypatch.setenv("CAP_TRIAL_CLIENT_ID", "app-trial")
    monkeypatch.setenv("CAP_TRIAL_CLIENT_SECRET", "legacy-env-must-be-ignored")

    # 1. Missing CAP_TRIAL_CLIENT_SECRET_FILE fails closed (never falls back to CAP_TRIAL_CLIENT_SECRET).
    monkeypatch.delenv("CAP_TRIAL_CLIENT_SECRET_FILE", raising=False)
    with pytest.raises(ValueError, match="CAP_TRIAL_CLIENT_SECRET_FILE"):
        dsb.trial_client()

    # 2. Valid 0600 file succeeds and uses the file's secret.
    sec_dir = tmp_path / "priv"
    sec_dir.mkdir(mode=0o700)
    sec = sec_dir / "secret"
    sec.write_text("file-secret-value\n")
    sec.chmod(0o600)
    monkeypatch.setenv("CAP_TRIAL_CLIENT_SECRET_FILE", str(sec))
    dsb.trial_client()
    assert captured["config"].client_secret == "file-secret-value"
    assert captured["config"].auth_type == "oauth-m2m"

    # 3. Missing path, directory, empty file, symlink, group-readable (0640), world-readable (0644) all fail closed.
    monkeypatch.setenv("CAP_TRIAL_CLIENT_SECRET_FILE", str(sec_dir / "nope"))
    with pytest.raises(ValueError, match="missing or unreadable"):
        dsb.trial_client()

    monkeypatch.setenv("CAP_TRIAL_CLIENT_SECRET_FILE", str(sec_dir))
    with pytest.raises(ValueError, match="regular file"):
        dsb.trial_client()

    empty = sec_dir / "empty"
    empty.write_text("   \n")
    empty.chmod(0o600)
    monkeypatch.setenv("CAP_TRIAL_CLIENT_SECRET_FILE", str(empty))
    with pytest.raises(ValueError, match="empty"):
        dsb.trial_client()

    link = sec_dir / "link"
    link.symlink_to(sec)
    monkeypatch.setenv("CAP_TRIAL_CLIENT_SECRET_FILE", str(link))
    with pytest.raises(ValueError, match="symlink"):
        dsb.trial_client()

    for bad_mode in (0o640, 0o644, 0o604):
        sec.chmod(bad_mode)
        monkeypatch.setenv("CAP_TRIAL_CLIENT_SECRET_FILE", str(sec))
        with pytest.raises(ValueError, match="group- or world-accessible"):
            dsb.trial_client()


def test_no_kit_drop_in_sets_the_model_variables_58_pins():
    # A later-numbered kit file setting either would win over 58-trial-model.json (env merges per key, later files win).
    # V-7 static half: proves only that kit drop-ins and templates do not set CLAUDE_CODE_SUBAGENT_MODEL
    # (not that Claude Code holds subagents to the runtime allowlist). This repo scan cannot see the platform's
    # /etc/claude-code/managed-settings.json (harbor_job.py:205-211).
    for f in sorted((REPO / "policies" / "claude").rglob("*.json")):
        env = json.loads(f.read_text()).get("env") or {}
        assert not {"ANTHROPIC_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"} & set(env), f
    for f in sorted((REPO / "policies" / "claude").rglob("*")):
        if f.is_file() and f.suffix != ".md":
            assert "CLAUDE_CODE_SUBAGENT_MODEL" not in f.read_text(errors="replace"), f
    # The environments' own drop-ins are rendered from templates: none may name either variable.
    client_files_dir = REPO / "infra" / "terraform" / "workspace" / "modules" / "client-files"
    for f in sorted((client_files_dir / "templates").glob("*.json.tftpl")):
        assert "ANTHROPIC_MODEL\"" not in f.read_text() and "CLAUDE_CODE_SUBAGENT_MODEL" not in f.read_text(), f
    for f in sorted(client_files_dir.rglob("*")):
        if f.is_file() and f.suffix != ".md":
            assert "CLAUDE_CODE_SUBAGENT_MODEL" not in f.read_text(errors="replace"), f
