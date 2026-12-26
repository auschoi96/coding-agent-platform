"""Read-only MCP tools over stdio for the profile selected at CLI startup."""

import argparse
import asyncio
import json
import re
from concurrent.futures import ThreadPoolExecutor

from . import __version__, read
from .errors import CliError, safe_text
from .review import study_id
from .transport import Client, HttpError

_TOOLS = {
    "list_studies": "List the study IDs, revisions and states visible to the signed-in user.",
    "study_status": "Check saved study progress and the outstanding decision. Execution counts are not scores.",
    "study_results": "Read verified metrics, coverage and uncertainty. Only ready results contain scores.",
}
_METRIC = (
    "name unit direction mean observed eligible baselineMean candidateMean delta low high ciStatus "
    "tasks baselineTrials candidateTrials"
)
_RUN_ID = r"[A-Za-z0-9_.:-]{1,128}"
_LABELS = {
    "runId": _RUN_ID,
    "currentRunId": _RUN_ID,
    "referenceRun": _RUN_ID,
    "candidateRun": _RUN_ID,
    "name": r"[a-z0-9][a-z0-9_]{0,63}",
    "unit": r"[\w%$€£¥°µ -]{1,16}(?:/(?:s|ms|min|hr|day|task|trial|request|run))?",
    "direction": r"(?:higher|lower)_is_better",
    "ciStatus": r"[a-z_]{1,32}",
    "verdict": r"[a-z_]{1,32}",
    "dataSetup": r"(?:Current|Modeled) data",
    "startupFailure": r"sandbox|ontology_discovery",
    "harness": r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}",
}


def register(root_subparsers) -> None:
    command = root_subparsers.add_parser("mcp", help="Serve read-only study tools over MCP stdio")
    command.set_defaults(handler=serve)


def _fields(record: dict, names: str) -> dict:
    """Copy scalar export fields only. Never relay arbitrary nested objects or prose."""
    if not isinstance(record, dict):
        raise CliError("Invalid results record.")
    result = {}
    for key in names.split():
        if key not in record:
            continue
        value = record[key]
        if key in _LABELS and value is not None:
            if (
                not isinstance(value, str)
                or not re.fullmatch(_LABELS[key], value)
                or value != safe_text(value)
            ):
                raise CliError("Invalid results label.")
        elif value is not None and type(value) not in (bool, int, float):
            raise CliError("Invalid results value.")
        result[key] = value
    return result


def _metrics(source: dict, key: str, target: dict) -> None:
    if key in source:
        values = source[key]
        if values is not None and not isinstance(values, list):
            raise CliError("Invalid results metrics.")
        target[key] = None if values is None else [_fields(row, _METRIC) for row in values]


def _run_summary(row: dict) -> dict:
    result = _fields(
        row, "runId currentRunId verdict costUsd originalReference referenceAfterExclusion dataSetup"
    )
    if not result.get("runId"):
        raise CliError("Missing run identity.")
    for key, fields in (
        ("evidence", "observedTasks passRate baselineRate delta low high"),
        (
            "observedSetup",
            "trials harness gatewayVerifiedTrials readerPairRevision startupFailure noPriorBaseline",
        ),
        ("pair", "referenceRun candidateRun verdict tasks margin delta low high"),
    ):
        if key in row:
            result[key] = None if row[key] is None else _fields(row[key], fields)
    if result.get("pair") is not None:
        _metrics(row["pair"], "metrics", result["pair"])
    for key in ("referenceMetrics", "comparisonMetrics"):
        _metrics(row, key, result)
    return result


def _read(client: Client, name: str, identifier: str | None) -> dict:
    args = argparse.Namespace(study_id=identifier, format="text", non_interactive=True)
    if name == "list_studies":
        return read.list_studies(args, client)
    if name == "study_status":
        status = read.status(args, client)
        if status["results"]:
            status["results"].pop("summary", None)
        return status
    if name != "study_results":
        raise CliError("Unknown HarnessOps tool.")
    # Use the same checked envelope as the terminal. Only give the assistant
    # structured measurements. Future export fields require explicit review.
    envelope = read.results(args, client)
    envelope.pop("summary", None)
    if envelope["state"] == "ready":
        export = envelope["results"]
        if not isinstance(export.get("runs"), list) or not export["runs"]:
            raise CliError("No verified runs in the export.")
        result = _fields(export, "version revision")
        if export.get("measurementMode") == "pilot":
            result.update(measurementMode="pilot", consistencyChecked=False, eligibleForPromotion=False)
        _metrics(export, "metrics", result)
        result["runs"] = [_run_summary(row) for row in export["runs"]]
        envelope["results"] = result
    return envelope


async def _stdio(client: Client) -> None:
    # Import the optional SDK only when serving. It owns initialization,
    # negotiation, JSON-RPC framing and shutdown.
    from mcp import MCPError, stdio_server, types
    from mcp.server import Server

    annotations = types.ToolAnnotations(
        read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False
    )
    parameter = {"study_id": {"type": "string", "pattern": "^[a-z0-9][a-z0-9_-]{0,63}$"}}
    tools = [
        types.Tool(
            name=name,
            description=description,
            annotations=annotations,
            input_schema={
                "type": "object",
                "properties": {} if name == "list_studies" else parameter,
                "required": [] if name == "list_studies" else ["study_id"],
                "additionalProperties": False,
            },
        )
        for name, description in _TOOLS.items()
    ]

    async def list_tools(ctx, params):
        if params and params.cursor is not None:
            raise MCPError(types.INVALID_PARAMS, "This tool list has no cursor.")
        return types.ListToolsResult(tools=tools)

    def reply(data: dict, *, error: bool = False):
        return types.CallToolResult(
            content=[types.TextContent(type="text", text=json.dumps(data, allow_nan=False))],
            structured_content=data,
            is_error=error,
        )

    def failure(code: str, message: str):
        return reply({"error": {"code": code, "message": message}}, error=True)

    async def call_tool(ctx, params):
        name = params.name
        if name not in _TOOLS:
            raise MCPError(types.INVALID_PARAMS, "Unknown HarnessOps tool.")
        args = params.arguments or {}
        expected = set() if name == "list_studies" else {"study_id"}
        if set(args) != expected or params.task or params.input_responses or params.request_state:
            return failure("invalid_arguments", "Use only the arguments shown in tools/list.")
        try:
            identifier = study_id(args["study_id"]) if expected else None
        except CliError:
            return failure("invalid_arguments", "Choose a study ID from list_studies.")
        try:
            data = await asyncio.get_running_loop().run_in_executor(worker, _read, client, name, identifier)
            return reply(data)
        except HttpError as error:
            if error.status in (401, 403):
                return failure("access_denied", "Check sign-in and delegated study permissions.")
            if error.status == 404:
                return failure("unavailable", "Check the study ID and its availability.")
            return failure("read_failed", "Could not read the study. Check the service.")
        except Exception:
            return failure("read_failed", "Could not verify the study response. Run harnessops doctor.")

    server = Server("harnessops", version=__version__, on_list_tools=list_tools, on_call_tool=call_tool)
    server.middleware.clear()  # Opt out of the SDK's default OpenTelemetry middleware.
    # Serialize the synchronous profile client, including across cancellation.
    with ThreadPoolExecutor(max_workers=1) as worker:
        async with stdio_server() as (reader, writer):
            await server.run(reader, writer, server.create_initialization_options())


def serve(args, client: Client) -> None:
    try:
        asyncio.run(_stdio(client))
    except ImportError:
        raise CliError("The HarnessOps MCP command requires the official mcp 2.3.0 package.") from None
