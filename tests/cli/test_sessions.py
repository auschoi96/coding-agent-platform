"""Offline selection, review, one-shot submission and caller-scoped run checks."""

import argparse
import hashlib
import json
import sys
import tempfile
import uuid
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock

import pytest
from harnessops import cli, sessions
from harnessops.errors import CliError
from harnessops.transport import HttpError

BASE = "/api/cc/benchmarks"
EXAMPLES = BASE + "/examples"
SESSIONS = BASE + "/sessions"
RUN = BASE + "/runs/71"
INTAKE = ["import-session", "--example-id", "case-1", "--label", "partly"]
TRACE = [*INTAKE, "--trace-id", "trace:4/1"]
UPLOAD = [*INTAKE, "--source-kind", "codex", "--file"]
CODEX = {
    "type": "response_item",
    "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "private"}]},
}
CLAUDE = {"type": "user", "sessionId": "s1", "message": {"role": "user", "content": "private"}}
MLFLOW = {"info": {}, "data": {"spans": [{"inputs": "private", "outputs": "example"}]}}


@pytest.fixture
def service(monkeypatch):
    client = Mock(user="analyst@example.com", workspace_id="12345", app="cap-admin")
    existing = {"exampleId": "saved", "label": "good", "sourceKind": "codex", "stepCount": 4}
    client.responses = {
        SESSIONS: {
            "sessions": [
                {
                    "sessionId": "trace:4/1",
                    "sourceKind": "agent_turns",
                    "sourceRevision": "a" * 64,
                    "codingAgent": "codex",
                    "turns": 4,
                    "model": "demo-1",
                    "lastTime": "2026-12-20T12:00:00.000Z",
                    "input": "private",
                },
                {
                    "sessionId": "trace:4/1",
                    "sourceKind": "session_review",
                    "sourceRevision": "b" * 64,
                    "messages": ["private"],
                },
            ],
            "notes": [],
        },
        EXAMPLES: {
            "user": client.user.upper(),
            "examples": [
                {**existing, "createdBy": client.user, "volumePath": "private", "notes": "private"},
                {**existing, "exampleId": "someone-else", "createdBy": "other@example.com"},
            ],
            "runs": [
                {
                    "run": 71,
                    "job": "intake",
                    "state": "RUNNING",
                    "result": None,
                    "url": "https://private.invalid",
                    "params": {
                        "created_by": client.user,
                        "example_id": "saved",
                        "label": "good",
                        "source_kind": "codex",
                        "source_session_id": "private",
                        "notes": "private",
                    },
                },
                {"run": 72, "job": "generate", "params": {"created_by": client.user}},
                {"run": 73, "job": "intake", "params": {"created_by": "other@example.com"}},
            ],
            "problem": None,
        },
        RUN: {
            "job": "intake",
            "run": 71,
            "state": "TERMINATED",
            "result": "SUCCESS",
            "intakeSummary": {**existing, "volumePath": "private", "trajectorySha256": "private"},
            "url": "https://private.invalid",
            "generateSummary": {"instructions": "private"},
            "error": None,
        },
    }
    client.get.side_effect = lambda path, params=None: deepcopy(client.responses[path])
    client.post.return_value = client.upload.return_value = {
        "run": 74,
        "exampleId": "case-1",
        "stagingPath": "private",
        "watchToken": "private",
    }

    def subparsers(parser):
        return next(action for action in parser._actions if isinstance(action, argparse._SubParsersAction))

    parser = cli.build_parser()
    evaluation = subparsers(subparsers(parser).choices["eval"])
    if "import-session" not in evaluation.choices:
        sessions.register(evaluation)
    monkeypatch.setattr(cli, "build_parser", lambda: parser)
    monkeypatch.setattr(cli, "Client", lambda **kwargs: client)
    monkeypatch.setattr("builtins.input", lambda: pytest.fail("Unexpected interactive prompt"))
    return client


@pytest.fixture
def export():
    with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as directory:
        path = Path(directory) / "private.jsonl"
        path.write_bytes(json.dumps(CODEX).encode() + b"\n")
        yield path


def terminal(monkeypatch, answer="import case-1"):
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    prompt = Mock(return_value=answer)
    monkeypatch.setattr("builtins.input", prompt)
    return prompt


def run(args, capsys, code=0):
    assert cli.main(["--profile", "team", "eval", *map(str, args)]) == code
    output = capsys.readouterr()
    assert "private" not in output.out + output.err
    if code:
        assert not output.out and output.err
    return output


def no_write(client):
    client.post.assert_not_called()
    client.upload.assert_not_called()


def test_only_callers_examples_and_recent_intake_metadata(service, capsys):
    service.responses[EXAMPLES]["problem"] = "private"
    result = json.loads(run(["examples", "--format", "json"], capsys).out)
    assert result["partial"] is True
    assert result["examples"] == [
        {"exampleId": "saved", "sourceKind": "codex", "label": "good", "stepCount": 4}
    ]
    assert [row["run"] for row in result["runs"]] == [71]
    text = run(["examples"], capsys).out
    assert "saved" in text and "Intake 71" in text and "someone-else" not in text
    no_write(service)


def test_scrubbed_legacy_run_does_not_block_other_examples_or_recover_a_private_id(service, capsys):
    del service.responses[EXAMPLES]["runs"][0]["params"]["example_id"]
    listed = json.loads(run(["examples", "--format", "json"], capsys).out)
    assert listed["examples"] and not listed["runs"]
    run(["import-status", "71"], capsys, code=1)
    assert RUN not in [call.args[0] for call in service.get.call_args_list]
    no_write(service)


def test_workspace_sessions_separate_sources_filter_invalid_ids_and_report_partial_access(service, capsys):
    data = service.responses[SESSIONS]
    data["notes"] = ["private"]
    data["sessions"].extend(
        {"sourceKind": "agent_turns", "sessionId": value, "sourceRevision": "a" * 64}
        for value in [" wrong ", "a?b", "https://private.invalid", "dapi" + "q" * 30, "a" * 161]
    )
    result = json.loads(run(["sessions", "--format", "json"], capsys).out)
    assert result["partial"] and len(result["sessions"]) == 2
    first, second = result["sessions"]
    assert first["sourceKind"] == "agent_turns" and first["turns"] == 4
    assert second["sourceKind"] == "session_review" and second["turns"] is None
    text = run(["sessions", "--source-kind", "session_review"], capsys).out
    assert "--reviewed-session-id trace:4/1" in text and "--trace-id" not in text
    no_write(service)


@pytest.mark.parametrize(
    "args",
    [
        [*TRACE, "--yes"],
        [*TRACE, "--example-id", "twice"],
        [*TRACE, "--file", "private.txt"],
        [*TRACE, "--source-kind", "codex"],
        [*TRACE, "--reviewed-session-id", "trace:4/1"],
        [*INTAKE, "--file", "private.txt"],
        [*INTAKE, "--trace-id", " trace:4/1 "],
        [*INTAKE, "--trace-id", "https://private.invalid"],
        [*INTAKE, "--trace-id", "a" * 161],
        ["import-session", "--trace-id", "trace:4/1", "--example-id", "bad.id", "--label", "good"],
        ["import-status", "0"],
        ["import-status", "9007199254740992"],
        ["import-status", "../private"],
    ],
)
def test_invalid_request_cannot_submit(service, args, capsys):
    run(args, capsys, code=2)
    no_write(service)


@pytest.mark.parametrize("args", [["examples"], ["import-status", "71"], TRACE])
def test_account_mismatch_stops_before_run_lookup_or_review(service, args, capsys):
    service.responses[EXAMPLES]["user"] = "different@example.com"
    run(args, capsys, code=1)
    assert RUN not in [call.args[0] for call in service.get.call_args_list]
    no_write(service)


@pytest.mark.parametrize("count", [0, 2])
def test_wrong_source_or_ambiguous_selection_refused(service, capsys, count):
    rows = service.responses[SESSIONS]["sessions"]
    service.responses[SESSIONS]["sessions"] = [rows[0]] * count + [rows[1]]
    run(TRACE, capsys, code=1)
    no_write(service)


@pytest.mark.parametrize("flags", [["--preview"], ["--non-interactive"], ["--format", "json"]])
def test_review_only_modes_never_submit(service, capsys, monkeypatch, flags):
    prompt = terminal(monkeypatch)
    result = json.loads(run([*TRACE, *flags], capsys).out)
    assert result["state"] == "review" and result["review"]["sourceKind"] == "agent_turns"
    assert result["review"]["sessionId"] == "trace:4/1" and result["review"]["turns"] == 4
    assert "cost unknown" in result["review"]["work"]
    prompt.assert_not_called()
    no_write(service)


@pytest.mark.parametrize("answer", ["", "yes", "import saved", "IMPORT CASE-1"])
def test_generic_or_wrong_confirmation_is_a_decline(service, monkeypatch, capsys, answer):
    prompt = terminal(monkeypatch, answer)
    assert "Stopped at review" in run(TRACE, capsys).out
    prompt.assert_called_once()
    no_write(service)


@pytest.mark.parametrize(
    "identifier,alias",
    [
        ("session-4", "session-4"),
        ("SESSION-4", "session-4"),
        ("Session/4", "session-4"),
        ("Session.4", "session-4-2"),
        ("a" * 72, "a" * 48),
    ],
)
def test_reject_session_alias_before_lookup_or_confirmation(service, monkeypatch, capsys, identifier, alias):
    prompt = terminal(monkeypatch)
    args = ["import-session", "--trace-id", identifier, "--label", "good", "--example-id", alias]
    output = run(args, capsys, code=2)
    assert alias not in output.err
    prompt.assert_not_called()
    service.get.assert_not_called()
    no_write(service)


def test_default_id_is_neutral_random_and_requires_its_own_confirmation(service, monkeypatch, capsys):
    args = ["import-session", "--reviewed-session-id", "trace:4/1", "--label", "good"]
    first = json.loads(run([*args, "--preview"], capsys).out)["review"]["exampleId"]
    second = json.loads(run([*args, "--preview"], capsys).out)["review"]["exampleId"]
    assert first != second
    for name in (first, second):
        assert name.startswith("ex-") and len(name) == 19
        int(name[3:], 16)
    prompt = terminal(monkeypatch, f"import {first}")
    assert "Stopped at review" in run(args, capsys).out
    prompt.assert_called_once()
    no_write(service)


@pytest.mark.parametrize(
    "flag,kind", [("--trace-id", "agent_turns"), ("--reviewed-session-id", "session_review")]
)
def test_workspace_intake_uses_exact_source_and_one_reviewed_post(service, monkeypatch, capsys, flag, kind):
    prompt = terminal(monkeypatch)
    output = run([*INTAKE, flag, "trace:4/1"], capsys)
    prompt.assert_called_once()
    assert kind in output.err and "import case-1" in output.err
    assert "cap-benchmark-intake" in output.err and "personal data" in output.err
    lookup = {"sourceKind": kind, "sessionKey": hashlib.sha256(b"trace:4/1").hexdigest()}
    assert [call.kwargs["params"] for call in service.get.call_args_list if call.args[0] == SESSIONS] == [
        lookup,
        lookup,
    ]
    assert ("a" if kind == "agent_turns" else "b") * 64 in output.err
    service.post.assert_called_once()
    service.upload.assert_not_called()
    path, body = service.post.call_args.args
    assert path == BASE + "/ingest"
    assert service.post.call_args.kwargs == {"headers": {"X-CC-Action": "ingest"}}
    assert uuid.UUID(body.pop("intakeRequestId")).version == 4
    assert body == {
        "sourceKind": kind,
        "sourceSessionId": "trace:4/1",
        "sourceRevision": ("a" if kind == "agent_turns" else "b") * 64,
        "exampleId": "case-1",
        "label": "partly",
    }
    result = json.loads(output.out)
    assert result["state"] == "submitted" and "eval import-status 74" in result["next"]


@pytest.mark.parametrize("reason", ["exists", "running"])
def test_existing_or_active_example_stops_before_prompt(service, monkeypatch, capsys, reason):
    prompt = terminal(monkeypatch)
    if reason == "exists":
        service.responses[EXAMPLES]["examples"][0]["exampleId"] = "case-1"
    else:
        service.responses[EXAMPLES]["runs"][0]["params"]["example_id"] = "case-1"
    run(TRACE, capsys, code=1)
    prompt.assert_not_called()
    no_write(service)


@pytest.mark.parametrize(
    "response",
    [
        CliError("private"),
        HttpError(503),
        {"run": True, "exampleId": "case-1"},
        {"run": 74, "exampleId": "other"},
    ],
)
def test_lost_or_malformed_submission_not_replayed(service, monkeypatch, capsys, response):
    terminal(monkeypatch)
    if isinstance(response, Exception):
        service.post.side_effect = response
    else:
        service.post.return_value = response
    assert "eval examples" in run(TRACE, capsys, code=1).err
    service.post.assert_called_once()
    service.upload.assert_not_called()


@pytest.mark.parametrize("run_id", ["72", "73", "74"])
def test_unowned_unknown_and_generation_runs_do_not_request_output(service, capsys, run_id):
    run(["import-status", run_id], capsys, code=1)
    service.get.assert_called_once_with(EXAMPLES)
    no_write(service)


def test_intake_status_requires_matching_job_and_registration(service, capsys):
    args = ["import-status", "71", "--format", "json"]
    status = json.loads(run(args, capsys).out)
    assert status["state"] == "registered" and status["stepCount"] == 4
    assert status["jobResult"] == "SUCCESS" and status["exampleId"] == "saved"
    assert [call.args[0] for call in service.get.call_args_list] == [EXAMPLES, RUN]
    service.responses[RUN]["intakeSummary"]["exampleId"] = "other"
    assert json.loads(run(args, capsys).out)["state"] == "unconfirmed"
    service.responses[RUN].update(state="RUNNING", result=None)
    assert json.loads(run(args, capsys).out)["state"] == "running"
    service.responses[RUN].update(state="TERMINATED", result="FAILED", error="private")
    assert json.loads(run(args, capsys).out)["state"] == "failed"
    no_write(service)


@pytest.mark.parametrize("field,value", [("run", 72), ("job", "generate")])
def test_mismatched_status_refused(service, capsys, field, value):
    service.responses[RUN][field] = value
    run(["import-status", "71"], capsys, code=1)
    no_write(service)


@pytest.mark.parametrize("kind,example", [("codex", CODEX), ("claude_code", CLAUDE), ("mlflow", MLFLOW)])
def test_one_explicit_redacted_file_exact_bytes_and_no_free_text_in_url(
    service, export, monkeypatch, capsys, kind, example
):
    raw = json.dumps(example, indent=2 if kind == "mlflow" else None).encode() + b"\n"
    export.write_bytes(raw)
    prompt = terminal(monkeypatch)

    def replace_after_review():
        export.write_bytes(b"changed after review")
        return "import case-1"

    prompt.side_effect = replace_after_review
    output = run([*INTAKE, "--file", export, "--source-kind", kind], capsys)
    prompt.assert_called_once()
    assert hashlib.sha256(raw).hexdigest() in output.err and "Other approvers" in output.err
    assert json.loads(output.out)["state"] == "submitted"
    service.post.assert_not_called()
    service.upload.assert_called_once_with(
        BASE + "/upload",
        raw,
        params={"example_id": "case-1", "source_kind": kind, "label": "partly"},
        headers={"Content-Type": "application/octet-stream", "X-CC-Action": "upload"},
    )


def test_preview_never_uploads_or_prints_content_or_local_paths(service, export, capsys):
    result = json.loads(run([*UPLOAD, export, "--format", "json"], capsys).out)
    assert result["state"] == "review" and result["review"]["records"] == 1
    assert result["review"]["bytes"] == export.stat().st_size
    no_write(service)


def test_upload_rejects_generic_consent_and_never_retries_a_lost_response(
    service, export, capsys, monkeypatch
):
    prompt = terminal(monkeypatch, "yes")
    run([*UPLOAD, export], capsys)
    no_write(service)
    prompt.return_value = "import case-1"
    service.upload.side_effect = CliError("private")
    assert "eval examples" in run([*UPLOAD, export], capsys, code=1).err
    service.upload.assert_called_once()


@pytest.mark.parametrize(
    "issue", ["symlink", "directory", "empty", "too_big", "unsupported_suffix", "absent"]
)
def test_only_explicit_small_regular_exports(service, export, capsys, issue):
    path = export
    if issue == "symlink":
        path = export.with_name("link.jsonl")
        path.symlink_to(export)
    elif issue == "directory":
        path = export.with_name("dir.jsonl")
        path.mkdir()
    elif issue == "empty":
        path.write_bytes(b"")
    elif issue == "too_big":
        with path.open("wb") as stream:
            stream.truncate(10 * 1024 * 1024 + 1)
    elif issue == "unsupported_suffix":
        path = export.rename(export.with_suffix(".bin"))
    else:
        path = export.with_name("missing.jsonl")
    run([*UPLOAD, path], capsys, code=2 if issue == "unsupported_suffix" else 1)
    service.get.assert_not_called()
    no_write(service)


@pytest.mark.parametrize(
    "data",
    [
        b"not json",
        b"\xff\x00",
        b"[]\n",
        b"{}\n",
        b'{"type":"x","type":"y"}',
        b'{"type":"session_meta","payload":{"id":"a"}}\n',
        json.dumps(CLAUDE).encode(),
        json.dumps(MLFLOW).encode(),
        b'{"type":"session_meta","payload":{"id":"a"}}\n'
        b'{"type":"session_meta","payload":{"id":"b"}}\n' + json.dumps(CODEX).encode(),
    ],
)
def test_invalid_or_mixed_export_cannot_submit(service, export, capsys, data):
    export.write_bytes(data)
    run([*UPLOAD, export], capsys, code=1)
    service.get.assert_not_called()
    no_write(service)


@pytest.mark.parametrize(
    "field",
    [
        {"client_secret": "private"},
        {"headers": {"Authorization": "private"}},
        {"arguments": json.dumps({"api_key": "private"})},
        {"arguments": json.dumps({"nested": json.dumps({"apiKey": "private"})})},
        {"output": "Authorization: Bearer private"},
        {"output": "credential password=private"},
        {"output": "dapi" + "a" * 30},
        {"output": "ghp_" + "r" * 28},
        {"output": "-----BEGIN PRIVATE KEY-----"},
        {"output": "person@example.invalid"},
        {"output": "/Users/private/path"},
        {"output": "https://reviewer@example.invalid/report"},
    ],
)
def test_obvious_sensitive_values_stop_before_review_or_staging(service, export, capsys, field):
    export.write_bytes(json.dumps({**CODEX, **field}).encode())
    assert "sensitive content" in run([*UPLOAD, export], capsys, code=1).err
    service.get.assert_not_called()
    no_write(service)


def test_redacted_values_allowed(service, export, capsys):
    export.write_bytes(
        json.dumps({**CODEX, "access_token": "<redacted>", "output": "secret=[REDACTED]"}).encode()
    )
    result = json.loads(run([*UPLOAD, export, "--preview"], capsys).out)
    assert result["state"] == "review"
    no_write(service)


@pytest.mark.parametrize("changed", ["turns", "lastTime", "removed", "sourceRevision"])
def test_workspace_selection_must_still_match_after_review(service, monkeypatch, capsys, changed):
    prompt = terminal(monkeypatch)

    def update():
        rows = service.responses[SESSIONS]["sessions"]
        if changed == "removed":
            rows.clear()
        elif changed == "sourceRevision":
            rows[0][changed] = "c" * 64
        else:
            rows[0][changed] = 6 if changed == "turns" else "2026-12-20T12:00:59.000+00:00"
        return "import case-1"

    prompt.side_effect = update
    run(TRACE, capsys, code=1)
    prompt.assert_called_once()
    no_write(service)


@pytest.mark.parametrize("invalid", [None, "", "0" * 63, "A" * 64, 0])
def test_no_intake_without_a_content_revision(service, monkeypatch, capsys, invalid):
    prompt = terminal(monkeypatch)
    service.responses[SESSIONS]["sessions"][0]["sourceRevision"] = invalid
    run(TRACE, capsys, code=1)
    prompt.assert_not_called()
    no_write(service)


@pytest.mark.parametrize("origin", ["file", "workspace"])
def test_example_id_taken_during_review_stops_both_paths(service, monkeypatch, export, capsys, origin):
    prompt = terminal(monkeypatch)

    def register_elsewhere():
        service.responses[EXAMPLES]["examples"].append(
            {"exampleId": "case-1", "createdBy": "other@example.com"}
        )
        return "import case-1"

    prompt.side_effect = register_elsewhere
    run([*UPLOAD, export] if origin == "file" else TRACE, capsys, code=1)
    prompt.assert_called_once()
    no_write(service)


@pytest.mark.parametrize("changed", ["example_owner", "count", "missing_summary", "unknown_count"])
def test_job_success_is_not_registration_without_matching_evidence(service, capsys, changed):
    row = service.responses[EXAMPLES]["examples"][0]
    job = service.responses[RUN]
    if changed == "example_owner":
        row["createdBy"] = "other@example.com"
    elif changed == "count":
        row["stepCount"] = 82
    elif changed == "missing_summary":
        job["intakeSummary"] = None
    else:
        row["stepCount"] = job["intakeSummary"]["stepCount"] = None
    result = json.loads(run(["import-status", "71", "--format", "json"], capsys).out)
    assert result["state"] == "unconfirmed" and "stepCount" not in result
    no_write(service)
