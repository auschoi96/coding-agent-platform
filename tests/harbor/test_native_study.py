"""Offline launch, provider, and evidence checks for sealed native comparisons."""

import asyncio
import hashlib
import io
import json
import shlex
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from harbor.cli.utils import parse_kwargs
from harbor.environments.base import ExecResult, SandboxBuildFailedError
from harbor.models.task.task import Task
from harbor.models.trial.error_policy import ERROR_POLICIES
from harbor.models.trial.paths import TrialPaths

import harbor_job as job
from cap_harbor import arms, databricks_sandbox as dbx, native_probe, native_study
from cap_harbor.results import digest
from conftest import HARBOR_DIR, REPO
from test_jobs_argv_smoke import _WHEEL_TASKS

HOST = "https://workspace.example.invalid"
IMAGE = "cat.cap_images.python-sdk@sha256:" + "a" * 64
PACKAGE = "example-sdk==0.12.0"
SDK = dict(name="with-sdk", runtime_image=IMAGE, sdk_package=PACKAGE)
TOOLS = "ontology_get_asset_info,ontology_list_domains,ontology_search"
SERVER = "system.ai.genie_one_mcp"
ONTOLOGY = dict(name="with-ontology", mcp_servers=SERVER, mcp_tools=TOOLS)
TASK = HARBOR_DIR / "tasks/cap-fix-median"


def parse(*specs, **over):
    args = dict(run_id="job-42", model="test-model", skills=[], mcp_servers=[], variant="study:explicit-components", agent="codex",
                n_concurrent=1, variant_pattern=job.VARIANT)
    return arms.parse(json.dumps(specs), **{**args, **over})


@pytest.mark.parametrize("bad", [
    {"runtime_image": IMAGE}, {"sdk_package": PACKAGE}, {**SDK, "model": "other"}, {**SDK, "agent": "command"},
    {**SDK, "skills": "other"}, {**SDK, "mcp_servers": SERVER}, {**SDK, "instructions_file": "x"},
    {**SDK, "variant": "extra"}, {**SDK, "mcp_servers": ""}, {**ONTOLOGY, "skills": ""},
    {**SDK, "dockerfile": "x"}, {**SDK, "command_setup_requirements": "x"}, {**SDK, **ONTOLOGY},
    {**ONTOLOGY, "mcp_servers": SERVER + ",other"}, {**ONTOLOGY, "mcp_servers": ""},
    {**ONTOLOGY, "mcp_tools": TOOLS + ",genie_ask"}, {**ONTOLOGY, "mcp_tools": TOOLS.split(",")},
    {**ONTOLOGY, "mcp_tools": ""}, {**ONTOLOGY, "mcp_tools": "ontology_search"},
    *[{**SDK, "runtime_image": v} for v in (None, IMAGE + "\n", IMAGE.upper(), IMAGE.replace("cap_images", "other"),
                                           IMAGE.replace("python-sdk", "a/b"), IMAGE.replace("@", ":latest@"))],
    *[{**SDK, "sdk_package": v} for v in ([], "X_y==0.1", "a--b==1.0", "x==1", "y==1.2.3.4.5", "x==1.0rc1",
                                         "x==1.0 --flag", "x>=1.2", "pkg[opt]==1.2", "a==1.2\n")],
])
def test_bad_native_specs(bad):
    with pytest.raises(ValueError):
        parse({"name": "candidate", **bad})


@pytest.mark.parametrize("over", [{"agent": "oracle"}, {"skills": ["x"]}, {"mcp_servers": [SERVER]},
                                  {"subagents_dir": "/x"}, {"variant": ""}, {"variant": "no-policy-tier"}, {"claude_dropins_dir": "/x"}])
def test_no_inheritance_or_multiple_candidates(over):
    for spec in (SDK, ONTOLOGY):
        with pytest.raises(ValueError):
            parse(spec, **over)
        with pytest.raises(ValueError):
            parse(spec, {"name": "extra"})


def test_real_skill_version_and_digest_match_harbor_lock(tmp_path, monkeypatch):
    from harbor.models.job.lock import _build_agent_skill_locks

    version = "skills/release-notes/v2"
    root = tmp_path / version
    skill = root / "release-notes"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: release-notes\ndescription: Draft a summary.\n---\n# Summary\n")
    arm = parse({"name": "with-skill", "skills": version})[1]
    args = SimpleNamespace(study_run_kind="measurement", shipped_components="none", skills_root=tmp_path)
    plan = SimpleNamespace(arm=arm, skill_dirs=[root])
    monkeypatch.setattr(job, "arm_config", lambda *_: {"agent": "claude-code"})
    labels = job.build_arm_provenance_labels(args, plan, digest)
    lock, = _build_agent_skill_locks([root])
    assert labels["study_skill_path"] == version and labels["study_skill_digest"] == lock.digest
    plan.skill_dirs = [tmp_path / "skills/release-notes/v1"]
    with pytest.raises(ValueError, match="cannot bind"):
        job.build_arm_provenance_labels(args, plan, digest)


def launch_args(tmp_path, harness, spec):
    # Use the actual wheel entry point arguments, including tier kwargs, reasoning effort,
    # shipped developer drop-ins, optional config path and the cassettes volume argument.
    key = "cap_harbor_codex" if harness == "codex" else "cap_harbor_regression"
    argv = next(args[1:] for name, task, args in _WHEEL_TASKS if name == key and task == "harbor")
    values = {
        "--suite": "suites/smoke.yaml", "--study-id": "local", "--study-run-kind": "measurement",
        "--study-revision": "1", "--value-card-digest": "1" * 64, "--study-lock-digest": "2" * 64,
        "--study-suite-digest": hashlib.sha256(Task(TASK).checksum.encode()).hexdigest(),
        "--shipped-components": "none", "--variant": "study:explicit-components", "--arms": json.dumps([spec]),
        "--policy-tier": REPO / "policies" / ("claude/standard/managed-settings.d" if harness == "claude-code"
                                             else "codex/standard"),
    }
    if harness == "claude-code":
        values["--developer-settings"] = Path(__file__).parent / "fixtures/developer-drop-ins"
    else:
        catalog = tmp_path / "model-catalog.json"
        catalog.write_text('{"models":[]}')
        values.update({"--codex-model-catalog": catalog, "--codex-config": tmp_path / "config.toml"})
    for flag, value in values.items():
        argv[argv.index(flag) + 1] = str(value)
    return argv


class EndPreflight(Exception):
    pass


def launched_plans(tmp_path, monkeypatch, harness, spec):
    orig = job.validate_study_args
    parsed = []

    def capture(a, pair):
        parsed.extend((a, pair))
        return orig(a, pair)

    monkeypatch.setattr(job, "validate_study_args", capture)
    monkeypatch.setattr(job, "WorkspaceClient", Mock(side_effect=EndPreflight))
    with pytest.raises(EndPreflight):
        job.main(launch_args(tmp_path, harness, spec))
    a, pair = parsed
    monkeypatch.setattr(job, "Path", lambda name: tmp_path if str(name) == "/tmp/harbor-jobs" else Path(name))
    return a, [job.plan_arm(a, arm, list(arm.mcp_servers), [], True, HOST, dbx.SANDBOX_TOKEN_COMMAND, 2)
               for arm in pair]


def options(plan):
    kwargs = parse_kwargs([v for i, v in enumerate(plan.cmd) if plan.cmd[i-1] == "--ek"])
    dbx.DatabricksSandboxEnvironment.preflight(kwargs)
    return kwargs


@pytest.mark.parametrize("harness", ["claude-code", "codex"])
@pytest.mark.parametrize("spec", [SDK, ONTOLOGY])
def test_shipped_launch_policy_and_evidence(tmp_path, monkeypatch, harness, spec):
    a, plans = launched_plans(tmp_path, monkeypatch, harness, spec)
    control, candidate = plans
    native_study.check_matching_settings(control, candidate)
    before, after = map(options, plans)
    assert control.arm.model == candidate.arm.model
    assert control.arm.agent == candidate.arm.agent == harness
    assert control.cmd[control.cmd.index("-c", 2) + 1] == candidate.cmd[candidate.cmd.index("-c", 2) + 1]
    assert not before.get("runtime_image") and not before.get("mcp_servers")
    cfg = job.arm_config(a, candidate, digest)
    labels = job.build_arm_provenance_labels(a, candidate, digest)
    assert labels["arm_config_digest"] != job.build_arm_provenance_labels(a, control, digest)["arm_config_digest"]
    manifest = arms.write_manifest(tmp_path, "job-42", [p.arm for p in plans], {p.arm.name: "test" for p in plans})
    recorded = json.loads(manifest.read_text())["arms"][1]
    for key in (["runtime_image", "sdk_package"] if spec == SDK else ["mcp_tools"]):
        assert cfg[key] == labels[key] == after[key] == recorded[key] == spec[key]
    if spec == SDK:
        assert before["absent_sdk_package"] == PACKAGE and "mcp_servers" not in after
        assert control.agent_kwargs == candidate.agent_kwargs
    else:
        assert before["ontology_control"] and after["mcp_servers"] == job.trial_mcp(HOST, [SERVER])
    name = job.mcp_name(SERVER)
    if harness == "claude-code":
        assert "permission_mode=dontAsk" in candidate.agent_kwargs
        for plan in plans:
            allowed = next(k for k in plan.agent_kwargs if k.startswith("allowed_tools=")).split("=", 1)[1].split(",")
            expected = [f"mcp__{name}__{tool}" for tool in TOOLS.split(",")] if plan is candidate and spec == ONTOLOGY else []
            assert [tool for tool in allowed if tool.startswith("mcp__")] == expected
            policy = json.loads((plan.local_out / "trial-settings/59-native-permissions.json").read_text())
            assert policy == {"allowManagedPermissionRulesOnly": True, "permissions": {"allow": allowed}}
    else:
        assert candidate.agent_kwargs == control.agent_kwargs == ["reasoning_effort=medium"]
        for kw in (before, after):
            managed = tomllib.loads(Path(kw["codex_managed_config"]).read_text())
            tier = tomllib.loads(Path(kw["codex_requirements"]).read_text())
            assert not tier["feedback"]["enabled"] and not managed["analytics"]["enabled"]
            if kw is after and spec == ONTOLOGY:
                assert list(managed["mcp_servers"]) == list(tier["mcp_servers"]) == [name]
                server = managed["mcp_servers"][name]
                assert server["enabled_tools"] == TOOLS.split(",")
                assert server["tools"] == {tool: {"approval_mode": "approve"} for tool in TOOLS.split(",")}
                assert server["default_tools_approval_mode"] == "prompt"
            else:
                assert not managed.get("mcp_servers") and tier["mcp_servers"] == {}
    (Path(candidate.settings_dirs[0]) / "extra.json").write_text("{}")
    with pytest.raises(ValueError, match="settings changed"):
        native_study.check_matching_settings(control, candidate)


@pytest.mark.parametrize("flag,value", [
    ("--image-schema", "another.cap_images"), ("--study-run-kind", "calibration"), ("--study-id", ""),
    ("--study-suite-digest", "c" * 64), ("--shipped-components", "config"), ("--suite", "suites/calibrated.yaml"),
    ("--agent-kwarg", "allowed_tools=mcp__anything"), ("--claude-settings", "extra"),
    ("--policy-tier-kwarg", "permission_mode=bypassPermissions"), ("--policy-tier-kwarg", "allowed_tools=*"),
])
def test_refused_before_workspace(tmp_path, monkeypatch, flag, value):
    monkeypatch.setattr(job, "WorkspaceClient", lambda: pytest.fail("preflight must stop before client creation"))
    with pytest.raises(SystemExit):
        job.main([*launch_args(tmp_path, "claude-code", SDK), flag, value])


@pytest.fixture(autouse=True)
def optional_parser(monkeypatch):
    # The Jobs install dockerfile-parse separately. Developer/CI venvs may omit it.
    # In that case use Harbor replay steps for the fixed smoke fixture only.
    import importlib.util
    from harbor.environments.snowflake.dockerfile_replay import CopyStep, ReplayPlan, RunStep

    if importlib.util.find_spec("dockerfile_parse") is None:
        def smoke_plan(path):
            assert path.read_text() == (TASK / "environment/Dockerfile").read_text()
            return ReplayPlan("ubuntu:24.04", workdir="/app", steps=[
                RunStep("mkdir -p /app", "/", {}, None), CopyStep(["app/"], "/app/", True)
            ])
        monkeypatch.setattr(dbx, "plan_from_dockerfile", smoke_plan)


def fake_sandbox(monkeypatch, tmp_path, kwargs, *, verifier=False, reported=IMAGE, output="verified\n"):
    task = Task(TASK)
    paths = TrialPaths(tmp_path / ("trial-" + kwargs["trial_arm"]))
    paths.mkdir()
    api = Mock()
    api.create_sandbox.return_value = SimpleNamespace(name="local")
    api.get_sandbox.return_value = SimpleNamespace(status=SimpleNamespace(state="RUNNING"),
        spec=SimpleNamespace(environment=SimpleNamespace(image_uri=reported) if reported else None))
    client = SimpleNamespace(config=SimpleNamespace(host=HOST), sandbox=api)
    monkeypatch.setenv("CAP_TRIAL_CLIENT_ID", "synthetic-trial")
    monkeypatch.setattr(dbx, "trial_client", lambda _: client)
    targets = ["/logs/verifier"] if verifier else ["/logs/verifier", "/logs/agent", "/logs/artifacts"]
    env = dbx.DatabricksSandboxEnvironment(
        task.paths.environment_dir, "local", paths.trial_dir.name + ("__verifier__default" if verifier else "__env"),
        paths, task.config.environment, auto_mounts=[{"type": "bind", "source": "/tmp", "target": t} for t in targets],
        **kwargs,
    )
    env._raw = AsyncMock(return_value=(0, "", ""))
    env.ensure_dirs = AsyncMock()
    env.upload_dir = AsyncMock()
    env.upload_file = AsyncMock()

    async def execute(command, **kw):
        # No Dockerfile commands, harnesses or HTTP calls are executed locally.
        is_probe = "def check_package(" in command
        return ExecResult(return_code=0, stdout=output if is_probe else "", stderr="")

    env.exec = AsyncMock(side_effect=execute)
    return env, api


def test_accepts_studio_adopted_suite_and_only_its_boolean_build_override(tmp_path):
    from cap_harbor.adopt_benchmark import _update_suite_files

    root = tmp_path / "evals/harbor"
    path = "tasks/cap-fix-median"
    task = Task(shutil.copytree(TASK, root / path))
    _update_suite_files(tmp_path, env="prod", suite_name="sample", task_rel_path=path, task_name=task.name,
                        work_type="report", margin=0.1, margin_rationale="Reviewed synthetic comparison tolerance.")
    suite = "envs/prod/suites/sample.yaml"
    digest = hashlib.sha256(task.checksum.encode()).hexdigest()
    native_study.validate_suite(root, suite, digest, lambda _: False)
    for override in ('force_build: "true"', 'force_build: 1', 'force_build: true\n  image: other'):
        (root / suite).write_text(f"environment:\n  {override}\ntasks:\n- path: {path}\n")
        with pytest.raises(ValueError, match="force_build"):
            native_study.validate_suite(root, suite, digest, lambda _: False)


@pytest.mark.parametrize("spec", [SDK, ONTOLOGY])
@pytest.mark.parametrize("force_build", [True, False])
def test_provider_real_options_and_replay_both_arms_and_separate_verifier(tmp_path, monkeypatch, spec, force_build):
    _, plans = launched_plans(tmp_path, monkeypatch, "claude-code", spec)
    for plan in plans:
        kw = options(plan)
        expected = kw.get("runtime_image")
        env, api = fake_sandbox(monkeypatch, tmp_path, kw, reported=expected)
        asyncio.run(env.start(force_build=force_build))
        boot = api.create_sandbox.call_args.kwargs["sandbox"].spec.environment
        assert (boot.image_uri if boot else None) == expected
        assert env._workdir == "/app" and env.upload_dir.call_args.args[1] == "/app/"
        receipt = env.trial_paths.trial_dir / "runtime-evidence.json"
        observed = json.loads(receipt.read_text())
        assert observed["arm"] == plan.arm.name
        if spec == SDK:
            assert observed["runtime_image"] == (expected or "default")
            assert observed["sdk_package"] == PACKAGE
            assert observed["sdk_status"] == ("present" if expected else "absent")
        elif plan is plans[1]:
            assert observed["tools_list_verified"] and observed["mcp_tools"] == TOOLS
            command = env.exec.call_args.args[0]
            assert dbx.SANDBOX_TOKEN_COMMAND + " | /usr/bin/python3 -I -S" in command
            assert "tools/call" not in command
        else:
            assert observed["mcp_servers"] == []
        verifier, api = fake_sandbox(monkeypatch, tmp_path, kw, verifier=True, reported=None)
        asyncio.run(verifier.start(force_build=force_build))
        assert api.create_sandbox.call_args.kwargs["sandbox"].spec.environment is None
        assert verifier._workdir == "/app" and verifier.upload_dir.await_count == 1
        assert not verifier.upload_file.called and json.loads(receipt.read_text()) == observed


@pytest.mark.parametrize("spec,index,reported,output", [
    (SDK, 1, None, "verified\n"), (SDK, 1, IMAGE[:-1] + "b", "verified\n"),
    (SDK, 1, IMAGE, ""), (SDK, 0, None, "unverified\n"), (ONTOLOGY, 1, None, "unverified\n"),
])
def test_unverifiable_is_infrastructure_error(tmp_path, monkeypatch, spec, index, reported, output):
    _, plans = launched_plans(tmp_path, monkeypatch, "codex", spec)
    env, api = fake_sandbox(monkeypatch, tmp_path, options(plans[index]), reported=reported, output=output)
    with pytest.raises(SandboxBuildFailedError):
        asyncio.run(env.start(force_build=False))
    api.delete_sandbox.assert_called_once()
    assert not (env.trial_paths.trial_dir / "runtime-evidence.json").exists()
    policy = ERROR_POLICIES["SandboxBuildFailedError"]
    assert not policy.has_valid_reward and not policy.should_grade


@pytest.mark.parametrize("conflict", ["prebuilt", "base", "replay", "task-mcp", "environment"])
def test_no_task_image_or_mcp_conflicts(tmp_path, monkeypatch, conflict):
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan
    task = Task(TASK)
    config = task.config.environment
    folder = tmp_path / "environment"
    shutil.copytree(task.paths.environment_dir, folder)
    if conflict == "prebuilt":
        config.docker_image = "other:latest"
    elif conflict == "base":
        monkeypatch.setattr(dbx, "_replay_plan", lambda _: ReplayPlan("custom:latest"))
    elif conflict == "replay":
        (tmp_path / "task.toml").write_text('[metadata]\nmcp_cassette_sha256 = "abc"\n')
    elif conflict == "task-mcp":
        config.mcp_servers = [{"name": "other"}]
    else:
        config.env = {"PATH": "/tmp"}
    with pytest.raises(ValueError):
        dbx.native_replay_plan(folder, config)


def test_path_venv_real_metadata_and_control_absence(tmp_path, monkeypatch):
    # No pip or downloads. Exercise the actual wrapped shell and metadata reader.
    venv = tmp_path / "nonstandard-venv"
    subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(venv)], check=True)
    info = next(venv.glob("lib/python*/site-packages")) / "example_sdk-0.12.0.dist-info"
    info.mkdir()
    metadata = info / "METADATA"
    metadata.write_text("Name: Example_SDK\nVersion: 0.12.0\n")
    image_env = tmp_path / "image.env"
    image_env.write_text(f'export PATH={shlex.quote(str(venv / "bin"))}:"$PATH"\n')
    monkeypatch.setattr(dbx, "_IMAGE_ENV_FILE", str(image_env))
    pair = parse(SDK)
    for arm in pair:
        kw = dict(arm.native_settings(), trial_arm=arm.name, image_schema="cat.cap_images",
                  codex_managed_config="config", codex_requirements="tier")
        env, _ = fake_sandbox(monkeypatch, tmp_path, kw)

        async def local(command, **kwargs):
            body, _ = env._wrap(command, kwargs["cwd"], None, None)
            proc = subprocess.run(["/bin/bash"], input=body, text=True, capture_output=True,
                                  env={"PATH": str(Path(sys.executable).parent), "HOME": str(tmp_path)}, check=False)
            return ExecResult(return_code=proc.returncode, stdout=proc.stdout, stderr=proc.stderr)

        env.exec = local
        env._from_image = arm is pair[1]
        asyncio.run(env._verify_native(env.options))
        if arm is pair[1]:
            metadata.write_text("Name: Example_SDK\nVersion: 0.12.1\n")
        else:
            env._from_image = True
        with pytest.raises(SandboxBuildFailedError):
            asyncio.run(env._verify_native(env.options))


class Response(io.BytesIO):
    def __init__(self, data, *, stream=False):
        self.status = 202 if data is None else 200
        self.stream = stream
        payload = json.dumps(data).encode()
        super().__init__((b": ping\n\ndata: " + payload + b"\n\n") if stream else payload)

    def getheader(self, key, default=None):
        if key == "Content-Type":
            return "text/event-stream" if self.stream else "application/json"
        return default


@pytest.mark.parametrize("missing", [False, True])
def test_listing_only_with_fake_streamable_http(monkeypatch, missing):
    methods = []

    class Connection:
        def __init__(self, host, timeout):
            assert host == "example.invalid"

        def request(self, verb, path, data, headers):
            assert verb == "POST" and path == "/test"
            self.body = json.loads(data)
            methods.append(self.body["method"])

        def getresponse(self):
            method = self.body["method"]
            if method == "notifications/initialized":
                return Response(None)
            if method == "initialize":
                result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}}
            else:
                available = TOOLS.split(",")
                if missing:
                    available.pop()
                result = {"tools": [{"name": name} for name in [*available, "other"]]}
            return Response({"jsonrpc": "2.0", "id": self.body["id"], "result": result}, stream=method == "tools/list")

        def close(self):
            pass

    monkeypatch.setattr(native_probe.http.client, "HTTPSConnection", Connection)
    assert native_probe.check_tools("example.invalid", "/test", TOOLS.split(","), "synthetic") is not missing
    assert methods == ["initialize", "notifications/initialized", "tools/list"]


@pytest.mark.parametrize("spec", [SDK, ONTOLOGY])
def test_only_verified_rewards_can_be_recorded(tmp_path, monkeypatch, spec):
    from test_results_rows import result, write

    _, plans = launched_plans(tmp_path, monkeypatch, "codex", spec)
    for plan in plans:
        kw = options(plan)
        root = plan.local_out
        env, _ = fake_sandbox(monkeypatch, root / "round-01", kw, reported=kw.get("runtime_image"))
        asyncio.run(env.start(force_build=False))
        trial = env.trial_paths.trial_dir
        res = result(trial.name, "task", "checksum", reward=1.0)
        res.config.environment.kwargs = kw
        (trial / "result.json").write_text(res.model_dump_json())
        write(root / "excluded-round-01" / "failed", result("failed", "task", "checksum", exc="SandboxBuildFailedError"))
        native_study.check_evidence(root, plan.arm)
        receipt = trial / "runtime-evidence.json"
        receipt.write_text('{"arm":"other"}')
        with pytest.raises(ValueError, match="evidence"):
            native_study.check_evidence(root, plan.arm)
        receipt.unlink()
        with pytest.raises(ValueError, match="evidence"):
            native_study.check_evidence(root, plan.arm)


@pytest.mark.parametrize("bad", [
    {"runtime_image": IMAGE}, {"sdk_package": PACKAGE}, {"runtime_image": IMAGE, "sdk_package": PACKAGE, "trial_arm": "current"},
    {"runtime_image": IMAGE, "sdk_package": PACKAGE, "image_schema": "other.cap_images"},
    {"runtime_image": IMAGE, "sdk_package": PACKAGE, "mcp_tools": TOOLS},
    {"absent_sdk_package": PACKAGE}, {"mcp_tools": TOOLS}, {"mcp_tools": "genie_ask"},
])
def test_direct_provider_preflight_rejects_unsupported_options(bad):
    defaults = dict(trial_arm="candidate", image_schema="cat.cap_images", claude_settings_dirs="/example")
    with pytest.raises(ValueError):
        dbx.DatabricksSandboxEnvironment.preflight({**defaults, **bad})


def test_custom_or_broader_tool_policies_fail_closed(tmp_path):
    for raw in ("allowed_tools=Read,mcp__server", "allowed_tools=*"):
        with pytest.raises(ValueError):
            native_study.claude_tools(["permission_mode=dontAsk", raw], TOOLS)
    (tmp_path / "policy.json").write_text(json.dumps({
        "allowManagedMcpServersOnly": True, "permissions": {"allow": ["mcp__server"]},
    }))
    with pytest.raises(ValueError):
        native_study.validate_settings("claude-code", [str(tmp_path)])
    (tmp_path / "config.toml").write_text('[mcp_servers.other]\ncommand = "unexpected"\n')
    with pytest.raises(ValueError):
        native_study.validate_settings("codex", [str(tmp_path)])
    with pytest.raises(ValueError):
        job.codex_managed_config(HOST, "helper", job.trial_mcp(HOST, [SERVER, "other"]), mcp_tools=TOOLS)


def test_ambiguous_json_cannot_change_pins():
    raw = json.dumps(SDK).replace('"name":', '"name":"shadow", "name":')
    with pytest.raises(ValueError, match="duplicate"):
        arms.parse(f"[{raw}]", run_id="job-1", model="test", agent="codex", skills=[], mcp_servers=[],
                   variant="study:explicit-components", n_concurrent=1, variant_pattern=job.VARIANT)
