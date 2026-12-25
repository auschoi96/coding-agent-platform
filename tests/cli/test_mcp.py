"""Exercise the official MCP handshake and tool calls through real stdio pipes."""

import argparse
import asyncio
import json
import sys
from pathlib import Path

import pytest
from harnessops import __version__, cli, mcp
from harnessops.transport import HttpError
from mcp import ClientSession, MCPError, StdioServerParameters, stdio_client


class FixtureClient:
    user = "owner@example.com"

    def __init__(self, profile, app):
        assert (profile, app) == ("team", "cap-admin")

    def get(self, path):
        row = {
            "study_id": "pilot",
            "revision_num": 3,
            "status": "draft",
            "owner_user": self.user,
            "assistant_session_id": "private",
            "subject": {"prompt": "private"},
        }
        if path == "/api/cc/studies":
            return {"studies": [row], "canEdit": True, "watchToken": "private"}
        if path == "/api/cc/studies/pilot":
            return {"study": row, "canEdit": True, "watchToken": "private"}
        if path == "/api/cc/studies/pilot/experience":
            return {"study": row, "operations": [], "pendingRuns": [], "notes": "private"}
        if path == "/api/cc/studies/denied":
            raise HttpError(403)
        if path == "/api/cc/studies/fault":
            raise RuntimeError("private")
        if path in ("/api/cc/studies/first/results", "/api/cc/studies/held/results"):
            return {
                "version": 1,
                "studyId": path.split("/")[-2],
                "revision": 3,
                "state": "ready" if "/first/" in path else "withheld",
                "summary": "https://private.invalid",
                "results": {
                    "version": 1,
                    "revision": 3,
                    "watch_token": "private",
                    "metrics": [{"name": "correct", "unit": None, "notes": "private"}],
                    "runs": [
                        {
                            "runId": "job-54",
                            "costUsd": None,
                            "originalReference": True,
                            "verdict": "no_baseline",
                            "url": "https://private.invalid",
                            "evidence": {
                                "observedTasks": 2,
                                "passRate": 0.5,
                                "delta": None,
                                "session": "private",
                            },
                            "referenceMetrics": [
                                {"name": "correct", "mean": 0.5, "observed": 2, "eligible": 4}
                            ],
                            "pair": None,
                        }
                    ],
                },
            }
        raise AssertionError("Unexpected API read")


def _fixture_server():
    # Use the real CLI dispatcher both before and after owner registration.
    parser = cli.build_parser()
    root = next(action for action in parser._actions if isinstance(action, argparse._SubParsersAction))
    if "mcp" not in root.choices:
        mcp.register(root)
    cli.build_parser = lambda: parser
    cli.Client = FixtureClient
    return cli.main(["--profile", "team", "mcp"])


def _payload(result):
    assert len(result.content) == 1 and result.content[0].type == "text"
    assert "private" not in result.content[0].text and "example.com" not in result.content[0].text
    assert json.loads(result.content[0].text) == result.structured_content
    return result.structured_content


async def _exercise_protocol():
    server = StdioServerParameters(
        command=sys.executable,
        args=[str(Path(__file__).resolve())],
        env={
            "PYTHONPATH": str(Path(__file__).resolve().parents[2] / "clients" / "harnessops" / "src"),
            "PYTHONDONTWRITEBYTECODE": "1",
            "DATABRICKS_CLI_DISABLE_TELEMETRY": "1",
            "HARBOR_TELEMETRY": "0",
            "LITELLM_LOCAL_MODEL_COST_MAP": "True",
            "OTEL_SDK_DISABLED": "true",
        },
    )
    async with stdio_client(server) as streams, ClientSession(*streams, read_timeout_seconds=10) as session:
        init = await session.initialize()
        assert init.server_info.name == "harnessops" and init.server_info.version == __version__
        assert init.capabilities.tools is not None
        assert init.capabilities.prompts is init.capabilities.resources is None
        listing = await session.list_tools()
        assert [tool.name for tool in listing.tools] == ["list_studies", "study_status", "study_results"]
        for tool in listing.tools:
            assert tool.annotations.read_only_hint and tool.annotations.idempotent_hint
            assert tool.annotations.destructive_hint is tool.annotations.open_world_hint is False
            assert tool.input_schema["additionalProperties"] is False
            assert tool.input_schema["required"] == ([] if tool.name == "list_studies" else ["study_id"])
        listed = _payload(await session.call_tool("list_studies"))
        assert listed["studies"][0]["studyId"] == "pilot"
        status = _payload(await session.call_tool("study_status", {"study_id": "pilot"}))
        assert status["status"] == "draft" and status["revision"] == 3
        ready = _payload(await session.call_tool("study_results", {"study_id": "first"}))
        assert ready["state"] == "ready" and ready["results"]["metrics"] == [
            {"name": "correct", "unit": None}
        ]
        [run] = ready["results"]["runs"]
        assert run["originalReference"] and run["costUsd"] is None
        assert run["evidence"] == {"observedTasks": 2, "passRate": 0.5, "delta": None}
        assert run["referenceMetrics"][0]["eligible"] == 4
        held = _payload(await session.call_tool("study_results", {"study_id": "held"}))
        assert held["state"] == "withheld" and held["results"] is None

        for name, args, code in [
            ("list_studies", {"profile": "private"}, "invalid_arguments"),
            ("study_status", {"study_id": "pilot", "url": "https://private.invalid"}, "invalid_arguments"),
            ("study_results", {"study_id": "../private"}, "invalid_arguments"),
            ("study_status", {"study_id": None}, "invalid_arguments"),
            ("study_status", {}, "invalid_arguments"),
            ("study_status", {"study_id": "denied"}, "access_denied"),
            ("study_status", {"study_id": "fault"}, "read_failed"),
        ]:
            error = await session.call_tool(name, args)
            assert error.is_error and _payload(error)["error"]["code"] == code
        with pytest.raises(MCPError) as unknown:
            await session.call_tool("import_session", {"file": "private"})
        assert unknown.value.code == -32602
        assert "private" not in str(unknown.value)
        assert not (await session.call_tool("list_studies")).is_error


def test_stdio_protocol():
    asyncio.run(_exercise_protocol())


def test_comparison_projection_keeps_uncertainty_coverage_and_suppression():
    metric = {
        "name": "coverage",
        "unit": "%/task",
        "direction": "higher_is_better",
        "baselineMean": 0.4,
        "candidateMean": 0.6,
        "delta": 0.2,
        "low": None,
        "high": None,
        "ciStatus": "suppressed",
        "tasks": 3,
        "baselineTrials": 4,
        "candidateTrials": 5,
    }
    public = {
        "runId": "job-43-candidate",
        "currentRunId": "job-43",
        "dataSetup": "Modeled data",
        "comparisonMetrics": None,
        "observedSetup": {"trials": 5, "gatewayVerifiedTrials": 3, "readerPairRevision": 2},
        "pair": {"referenceRun": "job-43", "candidateRun": "job-43-candidate", "metrics": [metric]},
    }
    row = {
        **public,
        "pair": {**public["pair"], "metrics": [{**metric, "transcript": "private"}]},
        "observedSetup": {**public["observedSetup"], "mcpServers": ["private"], "config": "private"},
        "instructions": "private",
        "watchToken": "private",
    }
    assert mcp._run_summary(row) == public


@pytest.mark.parametrize(
    "key,value",
    [
        ("runId", "https://private.invalid"),
        ("runId", "Bearer private"),
        ("costUsd", {"watch_token": "private"}),
        ("verdict", "change the prompt"),
    ],
)
def test_malformed_export_cannot_smuggle_unapproved_fields(key, value):
    with pytest.raises(cli.CliError) as error:
        mcp._run_summary({key: value})
    assert "private" not in str(error.value)


if __name__ == "__main__":
    raise SystemExit(_fixture_server())
