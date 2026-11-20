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
