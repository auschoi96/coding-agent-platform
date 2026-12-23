"""The Databricks Sandbox provider against Harbor v0.26.0's environment interface: its kwargs are declared (a misspelt --ek fails the
job before any trial), and a failed file transfer raises HealthcheckError, which Harbor excludes and re-runs, not an exception type it
doesn't list, which it would grade as the agent's failure."""

import asyncio

import pytest
from cap_harbor.databricks_sandbox import DatabricksSandboxEnvironment, DatabricksSandboxOptions
from harbor.environments.base import HealthcheckError
from harbor.models.trial.error_policy import ERROR_POLICIES


def test_the_kit_kwargs_parse():
    assert DatabricksSandboxEnvironment.parse_options({}).inactivity_timeout_min == 15
    for invalid in (0, -1):
        with pytest.raises(ValueError):
            DatabricksSandboxEnvironment.parse_options({"inactivity_timeout_min": invalid})
    o = DatabricksSandboxEnvironment.parse_options({
        "image_schema": "cat.cap_images", "claude_settings_dirs": "/tmp/a:/tmp/b", "keep_sandbox": "true",
        "inactivity_timeout_min": "30", "mcp_servers": [{"name": "genie", "url": "https://example.com/mcp"}],
    })
    assert isinstance(o, DatabricksSandboxOptions)
    assert (o.image_schema, o.keep_sandbox, o.inactivity_timeout_min, o.image_tag_suffix) == ("cat.cap_images", True, 30, "-sandbox")
    assert o.mcp_servers == [{"name": "genie", "url": "https://example.com/mcp"}]


@pytest.mark.parametrize("kwargs", [{"bogus": 1}, {"image_schemas": "cat.cap_images"}, {"inactivity_timeout_min": "soon"}])
def test_a_misspelt_or_wrong_kwarg_fails(kwargs):
    with pytest.raises(ValueError, match="Invalid kwargs"):
        DatabricksSandboxEnvironment.parse_options(kwargs)
    # The job's preflight, which Harbor runs before queueing any trial, checks the same way.
    with pytest.raises(ValueError, match="Invalid kwargs"):
        DatabricksSandboxEnvironment.preflight(kwargs)


class FailingSandbox(DatabricksSandboxEnvironment):
    """The provider with every Sandbox command failing, without a workspace: only the transfer code runs."""

    def __init__(self):  # noqa: D107 - BaseEnvironment's setup isn't needed for the transfer methods
        import logging
        self._sandbox_name = "sandboxes/x"
        self.logger = logging.getLogger("test")

    async def _raw(self, script, **_):
        return 1, "", "boom"

    async def exec(self, command, **_):
        from harbor.environments.base import ExecResult
        return ExecResult(stdout="", stderr="boom", return_code=1)


@pytest.mark.parametrize("call", [
    lambda e, tmp: e._write_bytes("/x", b"data"),
    lambda e, tmp: e._read_bytes("/x"),
    lambda e, tmp: e.upload_file(tmp / "f", "/x"),
    lambda e, tmp: e.upload_dir(tmp, "/x"),
    lambda e, tmp: e.download_dir("/x", tmp / "out"),
])
def test_a_failed_transfer_is_the_sandboxs_failure(tmp_path, call):
    (tmp_path / "f").write_text("x")
    with pytest.raises(HealthcheckError):
        asyncio.run(call(FailingSandbox(), tmp_path))
    policy = ERROR_POLICIES["HealthcheckError"]
    assert (policy.should_retry, policy.should_grade, policy.has_valid_reward) == (True, False, False)


class _RecordingSandbox(DatabricksSandboxEnvironment):
    """In-memory provider double that records create_sandbox specs, replayed steps and wrapped scripts."""

    def __init__(self, env_dir, *, plan=None, plan_error=None, image_schema="cat.cap_images", docker_image=None, pwd="/base", task_workdir=None):
        import logging
        from types import SimpleNamespace

        self.environment_dir = env_dir
        self.environment_name = "test"
        self.session_id = "sess-1"
        self.task_env_config = SimpleNamespace(docker_image=docker_image, workdir=task_workdir, env={}, mounts=[])
        self.logger = logging.getLogger("test.provider")
        self._image_schema = image_schema
        self._image_tag_suffix = "-sandbox"
        self._inactivity_timeout_min = 60
        self._keep_sandbox = False
        self._claude_settings = []
        self._mcp_servers = []
        self._mcp_replay_active = False
        self._from_image = False
        self._sandbox_name = None
        self._image_env = {}
        self._workdir = None
        self._pwd = pwd
        self._fixed_plan = plan
        self._plan_error = plan_error
        self.created_specs = []
        self.deleted = []
        self.exec_calls = []
        self.uploaded_files = []
        self.replayed = False

        outer = self

        class _FakeSandboxAPI:
            def create_sandbox(self, sandbox, sandbox_id):
                outer.created_specs.append(sandbox.spec)
                self.label = sandbox.display_name
                return SimpleNamespace(name=f"sandboxes/{sandbox_id}")

            def get_sandbox(self, name):
                return SimpleNamespace(name=name, display_name=self.label, status=SimpleNamespace(state="STATE_RUNNING"))

            def delete_sandbox(self, name):
                outer.deleted.append(name)

        self._client = SimpleNamespace(sandbox=_FakeSandboxAPI())

    def _plan(self):
        if self._plan_error is not None:
            raise self._plan_error
        assert self._fixed_plan is not None
        return self._fixed_plan

    def _mount_targets(self, *, writable_only=False):
        return []

    async def ensure_dirs(self, paths):
        return None

    async def _upload_environment_dir_after_start(self):
        return None

    async def _raw(self, script, **_):
        if script == "pwd":
            return 0, f"{self._pwd}\n", ""
        return 0, "", ""

    async def _replay(self, plan):
        self.replayed = True
        await super()._replay(plan)

    async def upload_file(self, src, dst):
        self.uploaded_files.append((src.name, dst))

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        from harbor.environments.base import ExecResult

        body, _ = self._wrap(command, cwd, env, user)
        self.exec_calls.append({"command": command, "cwd": cwd, "body": body, "user": user})
        # Simulate non-existent file destinations for `_replay_copy`'s `test -d <dest>` probe.
        rc = 1 if command.startswith("test -d ") else 0
        return ExecResult(stdout="", stderr="", return_code=rc)


def _fresh_trial(tmp_path):
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan

    (tmp_path / "Dockerfile").write_text("FROM ubuntu:24.04\n")
    return _RecordingSandbox(tmp_path, plan=ReplayPlan(base_image="ubuntu:24.04", workdir="/app", steps=[]))


@pytest.mark.parametrize("delete", [True, False])
def test_cancel_during_create_respects_harbor_finalizer_delete_policy(tmp_path, delete):
    import threading

    env = _fresh_trial(tmp_path)
    api = env._client.sandbox
    api_create = api.create_sandbox
    started, finish = threading.Event(), threading.Event()

    def create(**kwargs):
        started.set()
        assert finish.wait(5)
        response = api_create(**kwargs)
        completed.set()
        return response

    async def run():
        task = asyncio.create_task(env.start(False))
        assert await asyncio.to_thread(started.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        with pytest.raises(asyncio.CancelledError):
            await task
        assert env._lease is not None and not env.deleted
        finish.set()
        await asyncio.shield(env.stop(delete))
        assert await asyncio.to_thread(completed.wait, 5)

    completed = threading.Event()
    api.create_sandbox = create
    asyncio.run(run())
    assert len(env.created_specs) == 1 and len(env.deleted) == int(delete)
    assert env._sandbox_name is None and env._lease is None


def test_cancellation_before_first_identity_check_exposes_no_command_target(tmp_path):
    import threading
    from unittest.mock import Mock

    env = _fresh_trial(tmp_path)
    api = env._client.sandbox
    api.execute_command_sync = Mock()
    env._raw = DatabricksSandboxEnvironment._raw.__get__(env)
    get = api.get_sandbox
    started, finish = threading.Event(), threading.Event()

    def suspended(name):
        started.set()
        assert finish.wait(5)
        return get(name)

    async def run():
        pending = asyncio.create_task(env.start(False))
        assert await asyncio.to_thread(started.wait, 5)
        pending.cancel()
        try:
            with pytest.raises(asyncio.CancelledError):
                await pending
            with pytest.raises(HealthcheckError):
                await env._raw("pwd")
        finally:
            finish.set()
            await env.stop(True)

    api.get_sandbox = suspended
    asyncio.run(run())
    api.execute_command_sync.assert_not_called()
    assert len(env.deleted) == 1


def test_uncertain_create_only_reclaims_matching_id_and_label(tmp_path):
    from types import SimpleNamespace
    from unittest.mock import Mock
    from harbor.environments.base import SandboxBuildFailedError

    for own in (True, False):
        env = _fresh_trial(tmp_path)
        api = env._client.sandbox
        api.create_sandbox = Mock(side_effect=TimeoutError())
        api.get_sandbox = lambda name: SimpleNamespace(name=name, display_name=(
            api.create_sandbox.call_args.kwargs["sandbox"].display_name if own else "unrelated"
        ))
        with pytest.raises(SandboxBuildFailedError):
            asyncio.run(env.start(False))
        args = api.create_sandbox.call_args.kwargs
        assert args["sandbox_id"] != args["sandbox"].display_name
        assert env.deleted == (["sandboxes/" + args["sandbox_id"]] if own else [])
        assert not env.exec_calls


@pytest.mark.parametrize("outcome", ["ours", "other", "absent"])
def test_uncertain_create_reconciles_late_visibility_without_guessing(monkeypatch, outcome):
    from types import SimpleNamespace
    from unittest.mock import Mock
    from databricks.sdk.errors import NotFound
    from databricks.sdk.service import sandbox as sb
    from cap_harbor import sandbox_lifecycle as lifecycle

    clock = Mock(return_value=0)
    monkeypatch.setattr(lifecycle, "time", SimpleNamespace(monotonic=clock, sleep=Mock()))
    api = Mock()
    selected = lifecycle.TrialSandbox(api)
    api.create_sandbox.side_effect = TimeoutError()
    with pytest.raises(TimeoutError):
        selected.create(sb.SandboxSpec())
    observed = sb.Sandbox(name=selected.name, display_name=selected.label if outcome == "ours" else "unrelated")
    api.get_sandbox.side_effect = [NotFound("not yet")] * (15 if outcome == "absent" else 4) + [observed]
    result = selected.release()
    if outcome == "ours":
        assert result == "released"
        api.delete_sandbox.assert_called_once_with(selected.name)
    else:
        assert result == ("cleanup_unconfirmed" if outcome == "absent" else "identity_unverified")
        api.delete_sandbox.assert_not_called()
    api.stop_sandbox.assert_not_called()
    api.create_sandbox.assert_called_once()
    if outcome == "absent":
        api.get_sandbox.side_effect = None
        api.get_sandbox.return_value = sb.Sandbox(name=selected.name, display_name=selected.label)
        assert selected.release() == "released"
        api.delete_sandbox.assert_called_once_with(selected.name)


def test_lost_delete_does_not_transparently_retry_against_replacement(monkeypatch):
    import json
    from types import SimpleNamespace
    from unittest.mock import Mock
    import requests
    from databricks.sdk.core import ApiClient
    from databricks.sdk.service import sandbox as sb
    from cap_harbor import sandbox_lifecycle as lifecycle

    # Exercise the pinned SDK's real retry loop over an offline HTTP transport.
    clock = SimpleNamespace(time=lambda: 0, sleep=Mock())
    options = SimpleNamespace(host="https://example.invalid", workspace_id=None, debug_truncate_bytes=100,
                              retry_timeout_seconds=300, http_timeout_seconds=60, user_agent="test",
                              authenticate=dict, _custom_headers={}, max_connection_pools=1,
                              max_connections_per_pool=1, clock=clock, http_adapter=lifecycle.SandboxTransport())
    api = sb.SandboxAPI(ApiClient(options))
    lease = lifecycle.TrialSandbox(api)
    times = ["2026-12-22T00:00:00Z", "2026-12-22T00:00:01Z"]
    sent = []

    def reply(self, request, **kwargs):
        sent.append(request.method)
        if request.method == "DELETE":
            assert kwargs["timeout"] == 10
            if sent.count("DELETE") != 1:
                pytest.fail("SDK issued a second deletion without verifying identity")
            times.pop(0)
            raise requests.ConnectionError("synthetic lost reply")
        response = requests.Response()
        response.status_code = 200
        response.request, response.url = request, request.url
        response.headers["Content-Type"] = "application/json"
        response._content = json.dumps({"name": lease.name, "display_name": lease.label, "create_time": times[0]}).encode()
        return response

    monkeypatch.setattr(requests.adapters.HTTPAdapter, "send", reply)
    assert lease.create(sb.SandboxSpec()) == lease.name
    assert lease.release() == "identity_unverified"
    assert sent == ["POST", "GET", "DELETE", "GET"]
    clock.sleep.assert_called_once()

    def throttled(self, request, **kwargs):
        assert request.method == "GET" and kwargs["timeout"] == 10
        response = requests.Response()
        response.status_code = 429
        response.headers["Retry-After"] = "600"
        response._content_consumed = True
        return response

    monkeypatch.setattr(requests.adapters.HTTPAdapter, "send", throttled)
    with pytest.raises(RuntimeError, match="throttled"):
        lease.get()
    clock.sleep.assert_called_once()


def test_stopped_during_provisioning_fails_promptly_and_cleans_up(tmp_path):
    from types import SimpleNamespace
    from harbor.environments.base import SandboxBuildFailedError

    env = _fresh_trial(tmp_path)
    api = env._client.sandbox
    api.get_sandbox = lambda name: SimpleNamespace(name=name, display_name=api.label,
                                                 status=SimpleNamespace(state="SANDBOX_STATE_STOPPED"))
    with pytest.raises(SandboxBuildFailedError, match="STOPPED"):
        asyncio.run(env.start(False))
    assert len(env.deleted) == 1


def test_cleanup_rechecks_ownership_before_retry_or_stop(tmp_path, caplog, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock
    from databricks.sdk.errors import NotFound
    from cap_harbor import sandbox_lifecycle

    monkeypatch.setattr(sandbox_lifecycle, "time", SimpleNamespace(monotonic=lambda: 0, sleep=Mock()))

    for outcome in ("transient", "gone", "replaced", "stop", "unavailable"):
        env = _fresh_trial(tmp_path)
        api = env._client.sandbox
        asyncio.run(env.start(False))
        name = env._sandbox_name
        def delete(target):
            assert target == name
            if outcome == "gone":
                raise NotFound("already removed")
            if outcome == "replaced":
                api.label = "unrelated"
            if outcome == "transient" and api.delete_sandbox.call_count == 2:
                return
            raise TimeoutError("private error")
        api.delete_sandbox = Mock(side_effect=delete)
        api.stop_sandbox = Mock(side_effect=RuntimeError("private error") if outcome == "unavailable" else None)
        asyncio.run(env.stop(True))
        assert api.delete_sandbox.call_count == (1 if outcome in {"gone", "replaced"} else 2)
        assert api.stop_sandbox.call_count == int(outcome in {"stop", "unavailable"})
        if outcome in {"stop", "unavailable"}:
            api.stop_sandbox.assert_called_with(name)
            assert env._lease is not None
            api.delete_sandbox = Mock()
            asyncio.run(env.stop(True))
            api.delete_sandbox.assert_called_once_with(name)
        assert env._sandbox_name is None
    assert "private error" not in caplog.text


def test_cleanup_respects_keep_and_cleans_on_interrupted_replay_capture(tmp_path):
    from unittest.mock import AsyncMock

    for delete, keep in [(False, False), (True, True), (True, False)]:
        env = _fresh_trial(tmp_path)
        env._keep_sandbox = keep
        asyncio.run(env.start(False))
        env._mcp_replay_active = True
        env._collect_replay_log = AsyncMock(side_effect=asyncio.CancelledError())
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(env.stop(delete))
        assert len(env.deleted) == int(delete and not keep)


def test_shared_base_dockerfile_boots_sandbox_image_and_replays_overlay(tmp_path, caplog):
    from harbor.environments.snowflake.dockerfile_replay import CopyStep, ReplayPlan, RunStep

    (tmp_path / "repo.tar.gz").write_bytes(b"archive")
    (tmp_path / "Dockerfile").write_text("FROM cap-kit/py312-base:2026-11-28\n")
    plan = ReplayPlan(
        base_image="cap-kit/py312-base:2026-11-28",
        workdir="/app",
        steps=[
            CopyStep(sources=["repo.tar.gz"], dest="/tmp/repo.tar.gz", dest_is_dir=False),
            RunStep(command="tar -xzf /tmp/repo.tar.gz -C /app", workdir="/app", env={}, user=None),
        ],
    )
    env = _RecordingSandbox(tmp_path, plan=plan, image_schema="cat.cap_images")
    with caplog.at_level("WARNING", logger="test.provider"):
        asyncio.run(env.start(force_build=False))
    assert len(env.created_specs) == 1
    assert env.created_specs[0].environment.image_uri == "cat.cap_images.cap-kit-py312-base:2026-11-28-sandbox"
    assert env._from_image is True
    assert env.replayed is True
    assert env._workdir == "/app"
    assert ("repo.tar.gz", "/tmp/repo.tar.gz") in env.uploaded_files
    run_calls = [c for c in env.exec_calls if "tar -xzf /tmp/repo.tar.gz" in c["command"]]
    assert len(run_calls) == 1
    assert "/etc/sandbox-image.env" in run_calls[0]["body"]
    assert not [r for r in caplog.records if "results may differ" in r.message]


def test_shared_base_preserves_image_workdir_when_overlay_sets_none(tmp_path):
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan, RunStep

    (tmp_path / "Dockerfile").write_text("FROM cap-kit/py312-base:2026-11-28\n")
    plan = ReplayPlan(
        base_image="cap-kit/py312-base:2026-11-28",
        workdir="/",
        steps=[RunStep(command="echo ok", workdir="/", env={}, user=None)],
    )
    env = _RecordingSandbox(tmp_path, plan=plan, image_schema="cat.cap_images", pwd="/workspace")
    asyncio.run(env.start(force_build=False))
    assert env.created_specs[0].environment.image_uri == "cat.cap_images.cap-kit-py312-base:2026-11-28-sandbox"
    assert env.replayed is True
    assert env._workdir == "/workspace"


def test_prebuilt_docker_image_still_skips_replay(tmp_path):
    """Regression check for the four -sandbox tasks (docker_image set, force_build=False)."""
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan, RunStep

    (tmp_path / "Dockerfile").write_text("FROM cap-kit/py312-base:2026-11-28\n")
    plan = ReplayPlan(base_image="cap-kit/py312-base:2026-11-28", steps=[RunStep(command="echo bad", workdir="/", env={}, user=None)])
    env = _RecordingSandbox(tmp_path, plan=plan, image_schema="cat.cap_images", docker_image="alexgshaw/fix-git:20251031", pwd="/app")
    asyncio.run(env.start(force_build=False))
    assert env.created_specs[0].environment.image_uri == "cat.cap_images.alexgshaw-fix-git:20251031-sandbox"
    assert env._from_image is True
    assert env.replayed is False
    assert env._workdir == "/app"


@pytest.mark.parametrize("base", ["ubuntu:24.04", "library/ubuntu:24.04", "docker.io/ubuntu:24.04"])
def test_ubuntu_dockerfile_still_boots_default_and_replays_without_warning(tmp_path, caplog, base):
    """Regression check for FROM ubuntu:24.04 tasks (no docker_image, image_schema set)."""
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan, RunStep

    (tmp_path / "Dockerfile").write_text(f"FROM {base}\n")
    plan = ReplayPlan(base_image=base, workdir="/app", steps=[RunStep(command="echo hi", workdir="/app", env={}, user=None)])
    env = _RecordingSandbox(tmp_path, plan=plan, image_schema="cat.cap_images")
    with caplog.at_level("WARNING", logger="test.provider"):
        asyncio.run(env.start(force_build=False))
    assert env.created_specs[0].environment is None
    assert env._from_image is False
    assert env.replayed is True
    assert all("/etc/sandbox-image.env" not in c["body"] for c in env.exec_calls)
    assert not [r for r in caplog.records if "results may differ" in r.message]


@pytest.mark.parametrize("dockerfile_from,docker_image,image_schema,force_build", [
    # Calibrated suite: force_build=True bypasses both prebuilt docker_image and shared base images.
    ("cap-kit/py312-base:2026-11-28", "alexgshaw/fix-git:20251031", "cat.cap_images", True),
    # No image_schema configured (local run without Artifact Registry).
    ("cap-kit/py312-base:2026-11-28", None, None, False),
    # Single-component official image (no owner/name): still replays on default Ubuntu 24.04.
    ("python:3.12-slim", None, "cat.cap_images", False),
    # Digest-pinned FROM has no tag mapping for -sandbox suffix.
    ("cap-kit/py312-base@sha256:0123456789abcdef", None, "cat.cap_images", False),
])
def test_non_shared_base_or_force_build_falls_back_to_default_replay(tmp_path, caplog, dockerfile_from, docker_image, image_schema, force_build):
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan, RunStep

    (tmp_path / "Dockerfile").write_text(f"FROM {dockerfile_from}\n")
    plan = ReplayPlan(base_image=dockerfile_from, workdir="/", steps=[RunStep(command="echo hi", workdir="/", env={}, user=None)])
    env = _RecordingSandbox(tmp_path, plan=plan, image_schema=image_schema, docker_image=docker_image)
    with caplog.at_level("WARNING", logger="test.provider"):
        asyncio.run(env.start(force_build=force_build))
    assert env.created_specs[0].environment is None
    assert env._from_image is False
    assert env.replayed is True
    assert any("results may differ" in r.message for r in caplog.records)


def test_shared_base_without_tag_defaults_to_latest_sandbox(tmp_path):
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan, RunStep

    (tmp_path / "Dockerfile").write_text("FROM cap-kit/py312-base\n")
    plan = ReplayPlan(base_image="cap-kit/py312-base", steps=[RunStep(command="echo ok", workdir="/", env={}, user=None)])
    env = _RecordingSandbox(tmp_path, plan=plan, image_schema="cat.cap_images")
    asyncio.run(env.start(force_build=False))
    assert env.created_specs[0].environment.image_uri == "cat.cap_images.cap-kit-py312-base:latest-sandbox"
    assert env.replayed is True


def test_missing_shared_base_error_names_image_uri(tmp_path):
    from harbor.environments.base import SandboxBuildFailedError
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan

    (tmp_path / "Dockerfile").write_text("FROM cap-kit/py312-base:2026-11-28\n")
    plan = ReplayPlan(base_image="cap-kit/py312-base:2026-11-28", steps=[])
    env = _RecordingSandbox(tmp_path, plan=plan, image_schema="cat.cap_images")

    def boom(sandbox, sandbox_id):
        env._client.sandbox.label = "unrelated"
        raise RuntimeError("image not found")

    env._client.sandbox.create_sandbox = boom
    with pytest.raises(SandboxBuildFailedError, match=r"cat\.cap_images\.cap-kit-py312-base:2026-11-28-sandbox"):
        asyncio.run(env.start(force_build=False))


def test_invalid_dockerfile_fails_before_creating_sandbox(tmp_path):
    from harbor.environments.base import SandboxBuildFailedError
    from harbor.environments.snowflake.dockerfile_replay import UnsupportedDockerfileError

    (tmp_path / "Dockerfile").write_text("FROM ubuntu:24.04 AS a\nFROM ubuntu:24.04 AS b\n")
    env = _RecordingSandbox(
        tmp_path,
        plan_error=UnsupportedDockerfileError("Only single-stage Dockerfiles can be replayed"),
        image_schema="cat.cap_images",
    )
    with pytest.raises(SandboxBuildFailedError, match="UnsupportedDockerfileError"):
        asyncio.run(env.start(force_build=False))
    assert env.created_specs == []


class _SequencedExecSandbox(_RecordingSandbox):
    """Recording sandbox whose exec() returns a scripted sequence of ExecResults for RUN commands."""

    def __init__(self, env_dir, *, plan, responses):
        super().__init__(env_dir, plan=plan, image_schema=None)
        self._mcp_replay_active = False
        self._responses = list(responses)

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        from harbor.environments.base import ExecResult

        body, _ = self._wrap(command, cwd, env, user)
        self.exec_calls.append({"command": command, "cwd": cwd, "body": body, "user": user})
        if command.startswith(("mkdir -p ", "test -d ")):
            return ExecResult(stdout="", stderr="", return_code=1 if command.startswith("test -d ") else 0)
        assert self._responses, f"Unexpected exec call: {command}"
        return self._responses.pop(0)


@pytest.mark.parametrize(
    "marker",
    [
        "E: Failed to fetch ... File has unexpected size (123 != 456). Mirror sync in progress?",
        "E: Failed to fetch ... Hash Sum mismatch",
        "E: Failed to fetch ... File has unexpected size (100 != 200)",
    ],
)
def test_apt_get_transient_failure_retries_with_backoff_and_succeeds(tmp_path, monkeypatch, caplog, marker):
    from harbor.environments.base import ExecResult
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan, RunStep

    (tmp_path / "Dockerfile").write_text("FROM ubuntu:24.04\n")
    apt_cmd = "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git"
    plan = ReplayPlan(base_image="ubuntu:24.04", workdir="/app", steps=[RunStep(command=apt_cmd, workdir="/", env={}, user=None)])
    sleeps: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr("cap_harbor.databricks_sandbox.asyncio.sleep", fake_sleep)
    env = _SequencedExecSandbox(
        tmp_path,
        plan=plan,
        responses=[
            ExecResult(stdout="", stderr=marker, return_code=100),
            ExecResult(stdout=marker, stderr="", return_code=100),
            ExecResult(stdout="ok", stderr="", return_code=0),
        ],
    )
    with caplog.at_level("WARNING", logger="test.provider"):
        asyncio.run(env.start(force_build=False))

    run_calls = [c["command"] for c in env.exec_calls if "apt-get update" in c["command"]]
    assert len(run_calls) == 3
    assert sleeps == [5, 15]
    # Every apt-get attempt injects Acquire::Retries=5 via wrapper; retries clear partial lists first.
    assert all("-o Acquire::Retries=5" in c for c in run_calls)
    assert "/var/lib/apt/lists/partial/*" not in run_calls[0]
    assert "/var/lib/apt/lists/partial/*" in run_calls[1]
    assert "/var/lib/apt/lists/partial/*" in run_calls[2]
    assert len([r for r in caplog.records if "Transient apt-get failure" in r.message]) == 2
    assert env.deleted == []


def test_apt_get_transient_failure_exhausts_three_attempts_and_raises(tmp_path, monkeypatch):
    from harbor.environments.base import ExecResult, SandboxBuildFailedError
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan, RunStep

    (tmp_path / "Dockerfile").write_text("FROM ubuntu:24.04\n")
    apt_cmd = "apt-get update && apt-get install -y python3"
    plan = ReplayPlan(base_image="ubuntu:24.04", workdir="/app", steps=[RunStep(command=apt_cmd, workdir="/", env={}, user=None)])
    sleeps: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr("cap_harbor.databricks_sandbox.asyncio.sleep", fake_sleep)
    env = _SequencedExecSandbox(
        tmp_path,
        plan=plan,
        responses=[
            ExecResult(stdout="", stderr="Mirror sync in progress?", return_code=100),
            ExecResult(stdout="", stderr="Hash Sum mismatch", return_code=100),
            ExecResult(stdout="", stderr="File has unexpected size", return_code=100),
        ],
    )
    with pytest.raises(SandboxBuildFailedError, match=r"Dockerfile RUN failed \(100\): package mirror temporarily unavailable"):
        asyncio.run(env.start(force_build=False))
    run_calls = [c["command"] for c in env.exec_calls if "apt-get update" in c["command"]]
    assert len(run_calls) == 3
    assert sleeps == [5, 15]
    assert len(env.deleted) == 1


@pytest.mark.parametrize(
    "cmd,rc,stderr",
    [
        # Wrong exit code even with a transient marker.
        ("apt-get update && apt-get install -y git", 1, "Hash Sum mismatch"),
        ("apt-get update && apt-get install -y git", 2, "Mirror sync in progress"),
        # Deterministic apt error (exit 100, non-transient message).
        ("apt-get update && apt-get install -y no-such-pkg", 100, "E: Unable to locate package no-such-pkg"),
        # Non-apt command printing a transient string with exit 100 must NOT be retried or wrapped.
        ("python3 -c 'import sys; sys.exit(100)'", 100, "Mirror sync in progress"),
    ],
)
def test_non_transient_or_non_apt_failures_are_not_retried(tmp_path, monkeypatch, cmd, rc, stderr):
    from harbor.environments.base import ExecResult, SandboxBuildFailedError
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan, RunStep

    (tmp_path / "Dockerfile").write_text("FROM ubuntu:24.04\n")
    plan = ReplayPlan(base_image="ubuntu:24.04", workdir="/", steps=[RunStep(command=cmd, workdir="/", env={}, user=None)])
    sleeps: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr("cap_harbor.databricks_sandbox.asyncio.sleep", fake_sleep)
    env = _SequencedExecSandbox(tmp_path, plan=plan, responses=[ExecResult(stdout="", stderr=stderr, return_code=rc)])
    with pytest.raises(SandboxBuildFailedError, match=f"Dockerfile RUN failed \\({rc}\\)"):
        asyncio.run(env.start(force_build=False))
    assert sleeps == []
    assert len(env.exec_calls) == 1
    if "apt-get" not in cmd:
        assert env.exec_calls[0]["command"] == cmd
        assert "Acquire::Retries" not in env.exec_calls[0]["command"]


def test_transient_then_deterministic_apt_failure_stops_immediately(tmp_path, monkeypatch):
    from harbor.environments.base import ExecResult, SandboxBuildFailedError
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan, RunStep

    (tmp_path / "Dockerfile").write_text("FROM ubuntu:24.04\n")
    apt_cmd = "apt-get update && apt-get install -y missing-pkg"
    plan = ReplayPlan(base_image="ubuntu:24.04", workdir="/", steps=[RunStep(command=apt_cmd, workdir="/", env={}, user=None)])
    sleeps: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr("cap_harbor.databricks_sandbox.asyncio.sleep", fake_sleep)
    env = _SequencedExecSandbox(
        tmp_path,
        plan=plan,
        responses=[
            ExecResult(stdout="", stderr="Mirror sync in progress?", return_code=100),
            ExecResult(stdout="", stderr="E: Unable to locate package missing-pkg", return_code=100),
        ],
    )
    with pytest.raises(SandboxBuildFailedError, match="package not found") as failure:
        asyncio.run(env.start(force_build=False))
    assert "missing-pkg" not in str(failure.value)
    assert sleeps == [5]
    assert len(env.exec_calls) == 2


def test_apt_retries_wrapper_executes_valid_bash_and_passes_acquire_retries(tmp_path):
    """Prove the bash function wrapper passes -o Acquire::Retries=5 without altering step.command."""
    import subprocess
    from cap_harbor.databricks_sandbox import _APT_RETRIES_WRAPPER

    fake_bin = tmp_path / "bin"
    fake_bin.mkdir()
    fake_apt = fake_bin / "apt-get"
    fake_apt.write_text("#!/bin/bash\nprintf 'ARGS:%s|DF:%s\\n' \"$*\" \"${DEBIAN_FRONTEND:-}\"\n")
    fake_apt.chmod(0o755)
    script = _APT_RETRIES_WRAPPER + "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y git\n"
    proc = subprocess.run(
        ["/bin/bash", "-e", "-c", script],
        env={"PATH": f"{fake_bin}:/usr/bin:/bin"},
        capture_output=True,
        text=True,
        check=True,
    )
    lines = proc.stdout.strip().splitlines()
    assert lines == [
        "ARGS:-o Acquire::Retries=5 update|DF:",
        "ARGS:-o Acquire::Retries=5 install -y git|DF:noninteractive",
    ]


def test_retried_then_successful_build_leaves_zero_failed_rows_in_harbor_trials(tmp_path, monkeypatch):
    """A transient apt-get mirror flake absorbed inside _replay never reaches Harbor or harbor_trials."""
    from datetime import datetime, timezone
    import harbor_job
    from cap_harbor import results
    from harbor.environments.base import ExecResult
    from harbor.environments.snowflake.dockerfile_replay import ReplayPlan, RunStep
    from harbor.models.trial.config import AgentConfig, EnvironmentConfig, TaskConfig, TrialConfig
    from harbor.models.trial.result import AgentContext, AgentInfo, LocalTaskId, TimingInfo, TrialResult, VerifierResult

    (tmp_path / "Dockerfile").write_text("FROM ubuntu:24.04\n")
    plan = ReplayPlan(
        base_image="ubuntu:24.04",
        workdir="/app",
        steps=[RunStep(command="apt-get update && apt-get install -y python3", workdir="/", env={}, user=None)],
    )
    sleeps: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr("cap_harbor.databricks_sandbox.asyncio.sleep", fake_sleep)
    env = _SequencedExecSandbox(
        tmp_path,
        plan=plan,
        responses=[
            ExecResult(stdout="", stderr="File has unexpected size ... Mirror sync in progress?", return_code=100),
            ExecResult(stdout="done", stderr="", return_code=0),
        ],
    )
    # Step 1: start() absorbs the mirror flake inside _replay without raising SandboxBuildFailedError.
    asyncio.run(env.start(force_build=False))
    assert sleeps == [5]
    assert env.deleted == []

    # Step 2: Harbor records a single normal TrialResult (no exception_info, no excluded/ copy).
    run_dir = tmp_path / "run"
    job_dir = run_dir / "job-1"
    trial_dir = job_dir / "sample-task__abc123"
    trial_dir.mkdir(parents=True)
    now = datetime.now(timezone.utc)
    result = TrialResult(
        trial_name="sample-task__abc123",
        task_name="sample-task",
        task_id=LocalTaskId(path=tmp_path),
        trial_uri=trial_dir.as_uri(),
        task_checksum="a" * 64,
        config=TrialConfig(
            task=TaskConfig(path=tmp_path),
            agent=AgentConfig(name="claude-code", model_name="coding_default"),
            environment=EnvironmentConfig(),
        ),
        agent_info=AgentInfo(name="claude-code", version="1.0.0"),
        agent_result=AgentContext(n_input_tokens=100, n_output_tokens=20),
        verifier_result=VerifierResult(rewards={"reward": 1.0}),
        exception_info=None,
        started_at=now,
        finished_at=now,
        environment_setup=TimingInfo(started_at=now, finished_at=now),
        agent_execution=TimingInfo(started_at=now, finished_at=now),
        verifier=TimingInfo(started_at=now, finished_at=now),
    )
    (trial_dir / "result.json").write_text(result.model_dump_json())

    # Neither to_rerun nor trial_rows sees any failed or SandboxBuildFailedError attempt.
    assert harbor_job.to_rerun(job_dir) == []
    rows = results.trial_rows(run_dir, run_id="run-1", suite="suites/demo.yaml", kit_commit="c" * 40, policy_digest=None)
    assert len(rows) == 1
    assert rows[0]["reward_valid"] is True
    assert rows[0]["exception_type"] is None
    assert rows[0]["reward"] == 1.0


def test_is_transient_apt_failure_rejects_non_apt_commands_directly():
    from cap_harbor.databricks_sandbox import _is_apt_get_step, _is_transient_apt_failure
    from harbor.environments.base import ExecResult

    err = ExecResult(stdout="", stderr="Mirror sync in progress?", return_code=100)
    assert _is_apt_get_step("apt-get update") is True
    assert _is_apt_get_step("/usr/bin/apt-get install -y git") is True
    assert _is_apt_get_step("apt-get-wrapper update") is False
    assert _is_apt_get_step("python3 -c 'print(1)'") is False
    assert _is_transient_apt_failure("apt-get update", err) is True
    assert _is_transient_apt_failure("apt-get-wrapper update", err) is False
    assert _is_transient_apt_failure("python3 -c 'print(1)'", err) is False
