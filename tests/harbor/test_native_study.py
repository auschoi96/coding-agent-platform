"""Offline launch, provider, and evidence checks for sealed native comparisons."""

import asyncio
import hashlib
import io
import json
import runpy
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
ACCESS_HOST = HOST.removeprefix("https://")
ACCESS_PATH = f"/ai-gateway/mcp-services/{SERVER}"
DOMAIN_SCOPE = hashlib.sha256("café ß".encode("utf-8")).hexdigest()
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
    api.create_sandbox.side_effect = lambda sandbox, sandbox_id: SimpleNamespace(name=f"sandboxes/{sandbox_id}")
    api.get_sandbox.side_effect = lambda name: SimpleNamespace(
        name=name, display_name=api.create_sandbox.call_args.kwargs["sandbox"].display_name,
        status=SimpleNamespace(state="RUNNING"),
        spec=SimpleNamespace(environment=SimpleNamespace(image_uri=reported) if reported else None))
    client = SimpleNamespace(config=SimpleNamespace(host=HOST), sandbox=api)
    monkeypatch.setenv("CAP_TRIAL_CLIENT_ID", "synthetic-trial")

    def selected_client(_, *, reader=False):
        assert reader == bool(kwargs.get("reader_pair"))
        return client

    monkeypatch.setattr(dbx, "trial_client", selected_client)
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
            # The embedded source supports both modes. Trials must select discovery only.
            assert shlex.split(command)[-4:] == ["ontology", ACCESS_HOST, ACCESS_PATH, TOOLS]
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
    def __init__(self, data, *, stream=False, status=200):
        self.status = status
        self.stream = stream
        payload = b"" if data is None else json.dumps(data).encode()
        super().__init__((b": ping\n\ndata: " + payload + b"\n\n") if stream else payload)

    def getheader(self, key, default=None):
        if key == "Content-Type":
            return "text/event-stream" if self.stream else "application/json"
        if key == "Mcp-Session-Id":
            return "synthetic-session"
        return default


@pytest.mark.parametrize("missing", [False, True])
@pytest.mark.parametrize("ack", [202, 204, 200, 302, 401, 403, 429, 500])
def test_listing_only_with_fake_streamable_http(monkeypatch, missing, ack):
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
                assert "id" not in self.body
                return Response(None, status=ack)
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
    if ack not in (202, 204):
        with pytest.raises(ValueError):
            native_probe.check_tools("example.invalid", "/test", TOOLS.split(","), "synthetic")
        assert methods == ["initialize", "notifications/initialized"]
        return
    assert native_probe.check_tools("example.invalid", "/test", TOOLS.split(","), "synthetic") is not missing
    assert methods == ["initialize", "notifications/initialized", "tools/list"]


@pytest.mark.parametrize("ack", [202, 204])
def test_notification_ack_is_not_a_json_rpc_result(ack):
    with pytest.raises(ValueError):
        native_probe.rpc_result(Response({"jsonrpc": "2.0", "id": 1, "result": {}}, status=ack), 1)


@pytest.mark.parametrize("failure", [502, 503, 504, "timeout", "reset", "disconnect"])
@pytest.mark.parametrize("recover", [False, True])
def test_transient_discovery_restarts_once_without_reusing_any_partial_list(monkeypatch, failure, recover):
    methods = []
    pauses = []
    tools = TOOLS.split(",")

    class Connection:
        def __init__(self, host, timeout):
            assert host == "example.invalid"

        def request(self, verb, path, data, headers):
            self.body = json.loads(data)
            methods.append(self.body["method"])

        def getresponse(self):
            method = self.body["method"]
            if method == "initialize":
                return Response({"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": "2025-06-18"}})
            if method == "notifications/initialized":
                return Response(None, status=204)
            assert method == "tools/list"
            if self.body["id"] == 2:
                if recover and methods.count("initialize") == 2:
                    result = {"tools": [{"name": t} for t in tools]}
                else:
                    result = {"tools": [{"name": tools[0]}], "nextCursor": "cursor"}
                return Response({"jsonrpc": "2.0", "id": 2, "result": result})
            if isinstance(failure, str):
                raise {"timeout": TimeoutError, "reset": ConnectionResetError,
                       "disconnect": native_probe.http.client.RemoteDisconnected}[failure]
            return Response(None, status=failure)

        def close(self):
            pass

    monkeypatch.setattr(native_probe.http.client, "HTTPSConnection", Connection)
    monkeypatch.setattr(native_probe.time, "sleep", pauses.append)
    if recover:
        assert native_probe.check_tools("example.invalid", "/test", tools, "synthetic")
    else:
        with pytest.raises((TimeoutError, ConnectionResetError, native_probe._Unavailable)):
            native_probe.check_tools("example.invalid", "/test", tools, "synthetic")
    handshake = ["initialize", "notifications/initialized", "tools/list"]
    assert methods == handshake + ["tools/list"] + handshake + ([] if recover else ["tools/list"])
    assert pauses == [1]


def _rpc(request_id, result):
    return Response({"jsonrpc": "2.0", "id": request_id, "result": result})


def _discovery(tools=TOOLS):
    return [
        _rpc(1, {"protocolVersion": "2025-06-18"}),
        Response(None, status=204),
        _rpc(2, {"tools": [{"name": name} for name in tools.split(",")]}),
    ]


def test_managed_services_use_separate_discovery_only_sessions(monkeypatch, capsys):
    search, other = ["/ai-gateway/mcp-services/kit.tools." + name for name in ("search","other")]
    replies = {search: iter(_discovery("check")),
               other: iter([_rpc(1, {"protocolVersion":"2025-06-18"}), Response(None,status=204),
                            _rpc(2, {"tools": [], "nextCursor":"next"}),_rpc(3, {"tools":[]})])}
    calls = {search: [], other: []}

    class Connection:
        def __init__(self, host, timeout):
            assert host == ACCESS_HOST

        def request(self, method, path, data, headers):
            assert method == "POST"
            self.path = path
            call = json.loads(data)["method"]
            calls[path].append(call)
            if call == "initialize":
                assert "Mcp-Session-Id" not in headers

        def getresponse(self):
            return next(replies[self.path])

        def close(self):
            pass

    monkeypatch.setattr(native_probe.http.client, "HTTPSConnection", Connection)
    monkeypatch.setattr(sys, "argv", ["-c","services",ACCESS_HOST,"kit.tools.search","kit.tools.other"])
    monkeypatch.setattr(sys, "stdin", io.StringIO("synthetic-input"))
    with pytest.raises(SystemExit) as stopped:
        runpy.run_path(native_probe.__file__, run_name="__main__")
    assert stopped.value.code == 1 and capsys.readouterr() == ("tools_unavailable\n", "")
    assert calls[search] == ["initialize", "notifications/initialized", "tools/list"]
    assert calls[other] == calls[search] + ["tools/list"]


def test_discovery_bounds_batches_and_stops_at_deadline(monkeypatch):
    from threading import Barrier

    batch = Barrier(4, timeout=4)
    requests = []
    tick = [0]
    def discover(_, path, *args, **kwargs):
        requests.append(path)
        batch.wait()
        return True

    monkeypatch.setattr(native_probe, "_tool_session", discover)
    names = ["kit.tools.s" + str(n) for n in range(32)]
    assert native_probe.check_services(ACCESS_HOST, names, auth="synthetic") == "verified"
    assert sorted(requests) == sorted("/ai-gateway/mcp-services/" + n for n in names)

    def delayed(*args, **kwargs):
        tick[0] += 36
        return True

    monkeypatch.setattr(native_probe, "time", SimpleNamespace(monotonic=lambda: tick[0]))
    monkeypatch.setattr(native_probe, "_tool_session", delayed)
    assert native_probe.check_services(ACCESS_HOST, names, auth="synthetic") == "tools_unavailable"
    assert 0 < tick[0] <= 36 * 4


def test_service_names_are_validated_before_connecting(monkeypatch):
    connect = Mock()
    monkeypatch.setattr(native_probe.http.client,"HTTPSConnection",connect)
    for target in ("a.b", "a.b.c/other", "host.invalid?q", "a.b.c\n", "a.b.é"):
        with pytest.raises(ValueError):
            native_probe.check_services(ACCESS_HOST,["kit.tools.good",target],auth="synthetic")
    connect.assert_not_called()


def _page(request_id, domains, **extra):
    return _rpc(request_id, {"isError": False, "structuredContent": {"domains": domains, **extra},
                             "content": [{"type": "text", "text": "ignored synthetic text café ß"}]})


def _access_cli(monkeypatch, capsys, replies, expected, *, scope=DOMAIN_SCOPE, args=None,
                stdin="synthetic-input\n", retries=0):
    requests = []

    def record(verb, path, data, headers):
        requests.append((verb, path, json.loads(data), headers.copy()))

    connection = Mock()
    connection.request.side_effect = record
    connection.getresponse.side_effect = replies
    connect = Mock(return_value=connection)
    sleep = Mock()
    monkeypatch.setattr(native_probe.http.client, "HTTPSConnection", connect)
    monkeypatch.setattr(native_probe.time, "sleep", sleep)
    if args is None:
        args = [ACCESS_HOST, ACCESS_PATH, TOOLS, scope]
    monkeypatch.setattr(sys, "argv", ["-c", "access", *args])
    monkeypatch.setattr(sys, "stdin", io.StringIO(stdin))
    with pytest.raises(SystemExit) as exit_info:
        runpy.run_path(native_probe.__file__, run_name="__main__")
    assert exit_info.value.code == (0 if expected == "verified" else 1)
    assert capsys.readouterr() == (expected + "\n", "")
    assert sleep.call_count == retries
    assert connect.call_count == len(requests) == connection.close.call_count == len(replies)
    for call, (verb, path, body, headers) in zip(connect.call_args_list, requests):
        assert call.args == (ACCESS_HOST,)
        assert (verb, path) == ("POST", ACCESS_PATH)
        assert headers["Authorization"] == "Bearer synthetic-input"
        if body["method"] != "initialize":
            assert headers["Mcp-Session-Id"] == "synthetic-session"
            assert headers["MCP-Protocol-Version"] == "2025-06-18"
    return [body for _, _, body, _ in requests]


@pytest.mark.parametrize("matches,expected", [
    ([300], "verified"), ([0], "verified"), ([], "domain_not_visible"), ([0, 300], "ambiguous_domain"),
])
def test_access_exact_normalized_display_across_301_domains(monkeypatch, capsys, matches, expected):
    domains = [{"name": f"opaque-{i}", "display_name": f"Café ß {i}"} for i in range(301)]
    # Neither substrings, identifiers, descriptions nor a casefold-only match count.
    domains[1] = {"name": "café ß", "display_name": "CAFÉ SS", "description": "café ß"}
    for i in matches:
        domains[i]["display_name"] = "  ＣＡＦＥ\u0301 ß\u3000" if i == 300 else "Café ß"
    replies = _discovery()
    for i in range(4):
        token = {"next_page_token": f"opaque-page-{i + 1}"} if i < 3 else {}
        replies.append(_page(i + 3, domains[100 * i:100 * (i + 1)], **token))
    bodies = _access_cli(monkeypatch, capsys, replies, expected)
    assert [b["method"] for b in bodies[:3]] == ["initialize", "notifications/initialized", "tools/list"]
    for i, body in enumerate(bodies[3:]):
        arguments = {"page_size": 100}
        if i:
            arguments["page_token"] = f"opaque-page-{i}"
        assert body == {"jsonrpc": "2.0", "id": i + 3, "method": "tools/call",
                        "params": {"name": "ontology_list_domains", "arguments": arguments}}


def test_restricted_reader_discovery_and_definition_controls(monkeypatch, capsys):
    names = ["source.raw.items", "modeled.facts.items", "sealed.grading.expected"]
    positive = {"isError": False, "structuredContent": {"asset_id": names[0], "table": {"name": "items"}},
                "content": [{"type": "text", "text": "private fixture"}]}
    negative = {"isError": True, "content": [{"type": "text", "text": "Unable to read this asset"}]}
    calls = []
    def request(method, path, body=None, headers=None):
        assert headers["Authorization"] == "Bearer synthetic-input"
        if method == "GET":
            assert path.startswith("/api/2.1/unity-catalog/") and path.endswith("?include_browse=true")
            calls.append(path)
        else:
            assert method == "POST" and path == ACCESS_PATH
            calls.append(json.loads(body))
    conn = Mock()
    conn.request.side_effect = request
    monkeypatch.setattr(native_probe.http.client, "HTTPSConnection", Mock(return_value=conn))
    monkeypatch.setattr(sys, "argv", ["-c", "reader", ACCESS_HOST, ACCESS_PATH, TOOLS, "tools", *names])
    def check(replies, expected):
        calls.clear()
        conn.getresponse.side_effect = [*_discovery(), *replies]
        monkeypatch.setattr(sys, "stdin", io.StringIO("synthetic-input\n"))
        with pytest.raises(SystemExit) as info:
            runpy.run_path(native_probe.__file__, run_name="__main__")
        assert info.value.code == int(expected != "verified")
        assert capsys.readouterr() == (expected + "\n", "")
    def catalog_denials():
        return [Response(None, status=403) for _ in range(9)]
    def controls(*responses):
        return [*catalog_denials(), *(_rpc(i, result) for i, result in enumerate(responses, 3))]
    check(controls(positive, negative, negative, positive), "verified")
    assert calls[3:12] == [f"/api/2.1/unity-catalog/{kind}/{target}?include_browse=true"
                           for name in names for kind, target in (("catalogs", name.partition(".")[0]),
                                                                 ("schemas", name.rpartition(".")[0]), ("tables", name))]
    assert [b["params"]["arguments"]["asset_id"] for b in calls[12:]] == [*names, names[0]]
    assert all(b["params"]["name"] == "ontology_get_asset_info" for b in calls[12:])
    check([*catalog_denials()[:-1], Response(None, status=200)], "sandbox_scope")
    check([Response(None, status=401)], "sandbox_scope")
    check(controls(positive, negative, positive), "definition")
    check(controls(positive, {**negative, "structuredContent": {}}), "definition")
    check(controls(positive, negative, negative, negative), "tools_unavailable")
    check(controls({**positive, "structuredContent": {"asset_id": names[1]}}), "tools_unavailable")
    check(controls(positive, {"isError": True, "content": [{"type": "text", "text": "retry"}]}), "tools_unavailable")


def test_access_empty_page_and_paged_discovery_share_session(monkeypatch, capsys):
    tools = [{"name": name} for name in TOOLS.split(",")]
    replies = [*_discovery()[:2], _rpc(2, {"tools": tools[:1], "nextCursor": "more-tools"}),
               _rpc(3, {"tools": tools[1:]}), _page(4, [], next_page_token="more-domains"),
               _page(5, [{"name": "opaque", "display_name": "Café ß"}])]
    bodies = _access_cli(monkeypatch, capsys, replies, "verified")
    assert bodies[3]["params"] == {"cursor": "more-tools"}
    assert bodies[5]["params"]["arguments"] == {"page_size": 100, "page_token": "more-domains"}


@pytest.mark.parametrize("duplicate_id", [False, True])
def test_invalid_pagination_cannot_report_an_ambiguous_domain(monkeypatch, capsys, duplicate_id):
    first = {"name": "a", "display_name": "Café ß"}
    second = {**first, "name": "a" if duplicate_id else "b"}
    token = {} if duplicate_id else {"next_page_token": "repeated"}
    replies = [*_discovery(), _page(3, [first], next_page_token="repeated"), _page(4, [second], **token)]
    _access_cli(monkeypatch, capsys, replies, "unavailable")


@pytest.mark.parametrize("scope,tools,expected", [
    ("tools", TOOLS + ",other", "verified"),
    ("tools", "ontology_list_domains", "tools_unavailable"),
    (DOMAIN_SCOPE, "ontology_get_asset_info,ontology_list_domains", "tools_unavailable"),
])
def test_access_stops_after_discovery(monkeypatch, capsys, scope, tools, expected):
    bodies = _access_cli(monkeypatch, capsys, _discovery(tools), expected, scope=scope)
    assert [b["method"] for b in bodies] == ["initialize", "notifications/initialized", "tools/list"]


def test_legacy_ontology_cli_204_still_only_lists_tools(monkeypatch, capsys):
    connection = Mock()
    connection.getresponse.side_effect = _discovery()
    monkeypatch.setattr(native_probe.http.client, "HTTPSConnection", Mock(return_value=connection))
    monkeypatch.setattr(sys, "argv", ["-c", "ontology", ACCESS_HOST, ACCESS_PATH, TOOLS])
    monkeypatch.setattr(sys, "stdin", io.StringIO("synthetic-input\n"))
    runpy.run_path(native_probe.__file__, run_name="__main__")
    assert capsys.readouterr() == ("verified\n", "")
    methods = [json.loads(call.args[2])["method"] for call in connection.request.call_args_list]
    assert methods == ["initialize", "notifications/initialized", "tools/list"]


@pytest.mark.parametrize("step,status", [(0, 403), (1, 403), (2, 403), (3, 403), (3, 503)])
def test_access_denial_or_invocation_failure_is_redacted_and_final(monkeypatch, capsys, step, status):
    replies = [*_discovery()[:step], Response({"message": HOST + "/private-error"}, status=status)]
    _access_cli(monkeypatch, capsys, replies, "unavailable")


def test_access_one_fresh_discovery_only(monkeypatch, capsys):
    replies = [Response(None, status=503), *_discovery(), _page(3, [])]
    _access_cli(monkeypatch, capsys, replies, "domain_not_visible", retries=1)


@pytest.mark.parametrize("raw", [
    b'{"jsonrpc":"2.0","id":3,"error":{"message":"private-error"}}',
    b'{"jsonrpc":"2.0","id":3,"result":{"isError":true,"isError":false,"structuredContent":{"domains":[]}}}',
    b'{"jsonrpc":"2.0","id":3,"result":{"isError":false,"structuredContent":{"domains":[]},"content":[NaN]}}',
    b'{"jsonrpc":"2.0","id":4,"result":{"isError":false,"structuredContent":{"domains":[]}}}',
])
def test_access_rejects_ambiguous_or_invalid_rpc(monkeypatch, capsys, raw):
    response = Response(None)
    response.write(raw)
    response.seek(0)
    _access_cli(monkeypatch, capsys, [*_discovery(), response], "unavailable")


@pytest.mark.parametrize("bad", [
    {"content": [{"type": "text", "text": "café ß"}]}, {"isError": False},
    {"isError": True, "structuredContent": {"domains": []}},
    {"isError": 0, "structuredContent": {"domains": []}},
    {"structuredContent": {"domains": []}},
    *[{"isError": False, "structuredContent": page} for page in (
        None, {}, {"domains": {}}, {"domains": [], "nextPageToken": "unknown"},
        *[{"domains": [], "next_page_token": v} for v in (None, "", " ", 1, [])],
        *[{"domains": [entry]} for entry in (None, {}, {"name": "opaque"}, {"display_name": "café ß"},
             {"name": "opaque", "display_name": 1}, {"name": "opaque", "display_name": " "},
             {"name": "opaque", "display_name": "other", "description": False})],
        {"domains": [{"name": "opaque", "display_name": "other"}] * 101},
    )],
])
def test_access_bad_later_page_never_verifies_an_early_match(monkeypatch, capsys, bad):
    first = _page(3, [{"name": "opaque", "display_name": "Café ß"}], next_page_token="sensitive")
    _access_cli(monkeypatch, capsys, [*_discovery(), first, _rpc(4, bad)], "unavailable")


@pytest.mark.parametrize("tokens", [["a", "b", "a"], [str(i) for i in range(8)]])
def test_access_cycle_or_page_budget_fails_closed(monkeypatch, capsys, tokens):
    pages = [_page(i, [], next_page_token=t) for i, t in enumerate(tokens, 3)]
    _access_cli(monkeypatch, capsys, [*_discovery(), *pages], "unavailable")


@pytest.mark.parametrize("index,bad", [
    *[(0, host) for host in (HOST, "a@b.invalid", "a.invalid:443", "a..invalid", "-a.invalid", "127.0.0.1")],
    (1, ACCESS_PATH + "?query"), (1, "/other"), (2, TOOLS + ",other"), (2, "ontology_list_domains"),
    (3, DOMAIN_SCOPE.upper()), (3, DOMAIN_SCOPE[:-1]), (3, "café ß"), (3, "tools\n"),
])
def test_access_invalid_target_or_scope_never_connects(monkeypatch, capsys, index, bad):
    args = [ACCESS_HOST, ACCESS_PATH, TOOLS, DOMAIN_SCOPE]
    args[index] = bad
    _access_cli(monkeypatch, capsys, [], "unavailable", args=args)


def test_isolated_access_cli_missing_stdin(monkeypatch, capsys):
    _access_cli(monkeypatch, capsys, [], "unavailable", stdin="")
    proc = subprocess.run([sys.executable, "-I", "-S", "-c", Path(native_probe.__file__).read_text(),
                           "access", ACCESS_HOST, ACCESS_PATH, TOOLS, "tools"],
                          input="", capture_output=True, text=True)
    assert (proc.returncode, proc.stdout, proc.stderr) == (1, "unavailable\n", "")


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
