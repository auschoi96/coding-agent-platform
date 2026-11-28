"""The Databricks Sandbox provider against Harbor v0.26.0's environment interface: its kwargs are declared (a misspelt --ek fails the
job before any trial), and a failed file transfer raises HealthcheckError, which Harbor excludes and re-runs, not an exception type it
doesn't list, which it would grade as the agent's failure."""

import asyncio

import pytest
from cap_harbor.databricks_sandbox import DatabricksSandboxEnvironment, DatabricksSandboxOptions
from harbor.environments.base import HealthcheckError
from harbor.models.trial.error_policy import ERROR_POLICIES


def test_the_kit_kwargs_parse():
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
                return SimpleNamespace(name=f"sandboxes/{sandbox_id}")

            def get_sandbox(self, name):
                return SimpleNamespace(status=SimpleNamespace(state="STATE_RUNNING"))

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
