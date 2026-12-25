"""Discover workspace session metadata and explicitly register one reviewed example."""

import argparse
import hashlib
import json
import math
import os
import re
import stat
import uuid
from pathlib import Path

from . import review
from .errors import CliError, safe_text
from .transport import Client, HttpError

_BASE = "/api/cc/benchmarks"
_WORKSPACE = ("agent_turns", "session_review")
_UPLOAD = ("claude_code", "codex", "mlflow")
_LABELS = ("good", "bad", "partly")
_MAX_BYTES = 10 * 1024 * 1024
_EXAMPLE = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_SESSION = re.compile(r"[A-Za-z0-9._:/-]{1,160}")
_TIMESTAMP = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)")
_ACTIVE = {"QUEUED", "PENDING", "RUNNING", "BLOCKED", "TERMINATING", "WAITING", "WAITING_FOR_RETRY"}
_INVALID = "Could not verify the session intake record. Check eval examples."
_UNCERTAIN = "Intake was not confirmed. Check recent runs with eval examples before making another request."
_REDACT = "Remove sensitive content and personal data from the session export before importing it."
_FORMAT = "Choose a valid single-session export in the selected JSON or JSONL format."
# Reject recognizable credentials before the shared staging area. Intake's
# own redaction happens after staging and cannot guarantee removal of personal data.
_SENSITIVE = re.compile(
    r"(?i)\b(?:(?:dapi|dkea|dose)[\w-]{6,}|(?:AKIA|ASIA)[A-Z0-9]{16}|"
    r"(?:gh[pousr]_|github_pat_|sk-|xox[a-z]-)[\w-]{16,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|bearer\s+[\w.~+/=-]+)"
    r"|-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----|://[^\s/\"']{1,512}@"
    r"|(?<![\w.+-])[\w.+-]{1,64}@[\w.-]{1,190}\.[a-z]{2,}|/(?:Users|home)/[^/\s]+/"
)
_KEY = (
    r"(?:(?:access|refresh|confirm|watch|auth|id)[_-]?)?token|(?:client[_-]?)?secret|"
    r"password|passwd|pwd|api[_-]?key|authorization|cookie|private[_-]?key"
)
_CREDENTIAL_KEY = re.compile(rf"(?:^|[-_.])(?:{_KEY})$", re.I)
_ASSIGNMENT = re.compile(rf"(?:{_KEY})['\"]?\s*[:=]\s*['\"]?", re.I)
_REDACTED = re.compile(r"""(?:\[redacted\]|<redacted>|\*{3,})(?=$|[\s,;'"&])""", re.I)


class _Once(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        if getattr(namespace, self.dest, None) is not None:
            raise CliError("Specify each intake selection only once.", code=2)
        setattr(namespace, self.dest, values)


def register(eval_subparsers) -> None:
    listing = eval_subparsers.add_parser("examples", help="List your active examples and recent intake runs")
    listing.set_defaults(handler=examples, render=_render_examples)
    picker = eval_subparsers.add_parser(
        "sessions", help="List authorized workspace session IDs without transcripts"
    )
    picker.add_argument("--source-kind", choices=_WORKSPACE)
    picker.set_defaults(handler=sessions, render=_render_sessions)

    intake = eval_subparsers.add_parser(
        "import-session", help="Review one session for registration as an example"
    )
    intake.add_argument(
        "--example-id", action=_Once, help="Neutral example ID (default is generated at random)"
    )
    intake.add_argument("--label", choices=_LABELS, action=_Once, required=True)
    source = intake.add_mutually_exclusive_group(required=True)
    source.add_argument(
        "--trace-id", action=_Once, help="Workspace agent_turns session ID from eval sessions"
    )
    source.add_argument(
        "--reviewed-session-id", action=_Once, help="Workspace session_review ID from eval sessions"
    )
    source.add_argument("--file", action=_Once, type=Path, help="Explicit redacted export up to 10 MiB")
    intake.add_argument("--source-kind", action=_Once, choices=_UPLOAD, help="Required with --file only")
    intake.add_argument("--preview", action="store_true", help="Show the review without submitting")
    intake.set_defaults(handler=import_session, render=review.render_decision)

    check = eval_subparsers.add_parser("import-status", help="Check one of your recent intake runs")
    check.add_argument("run", type=_run_number)
    check.set_defaults(handler=import_status, render=review.render_decision)


def _run_number(raw: str) -> int:
    if not re.fullmatch(r"[1-9][0-9]{0,15}", raw) or int(raw) >= 2**53:
        raise CliError("Use the numeric intake run ID shown by eval examples.", code=2)
    return int(raw)


def _count(value) -> int | None:
    return value if type(value) is int and 0 <= value < 2**53 else None


def _identifier(value, pattern=_SESSION) -> bool:
    return (
        isinstance(value, str)
        and bool(pattern.fullmatch(value))
        and "://" not in value
        and not value.startswith("//")
        and not _SENSITIVE.search(value)
        and safe_text(value) == value
    )


def _rows(response: dict, key: str) -> list:
    rows = response.get(key)
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise CliError(_INVALID)
    return rows


def _caller(client, name) -> bool:
    return isinstance(name, str) and bool(name) and name.lower() == client.user.lower()


def _inventory(client: Client) -> dict:
    data = client.get(_BASE + "/examples")
    if not _caller(client, data.get("user")):
        raise CliError("The example list does not match the verified user. Run doctor.")
    return data


def _identity(example, source, label) -> dict:
    if not _identifier(example, _EXAMPLE) or source not in _WORKSPACE + _UPLOAD or label not in _LABELS:
        raise CliError(_INVALID)
    return {"exampleId": example, "sourceKind": source, "label": label}


def _job(row: dict) -> dict:
    run = _count(row.get("run"))
    if not run or row.get("job") != "intake":
        raise CliError(_INVALID)
    state = row.get("state")
    result = row.get("result")
    if not isinstance(state, str) or state not in _ACTIVE | {
        "TERMINATED",
        "INTERNAL_ERROR",
        "SKIPPED",
        "CANCELED",
    }:
        state = "UNKNOWN"
    if result not in (None, "SUCCESS", "FAILED", "CANCELED", "TIMED_OUT", "SKIPPED", "RUN_EXECUTION_ERROR"):
        result = "UNKNOWN"
    return {"run": run, "jobState": state, "jobResult": result}


def _own_run(client: Client, row: dict) -> dict | None:
    params = row.get("params")
    if (
        row.get("job") != "intake"
        or not isinstance(params, dict)
        or not _caller(client, params.get("created_by"))
        or not _identifier(params.get("example_id"), _EXAMPLE)
    ):
        return None
    identity = _identity(params.get("example_id"), params.get("source_kind"), params.get("label"))
    return {**identity, **_job(row)}


def examples(args, client: Client) -> dict:
    data = _inventory(client)
    visible = []
    for row in _rows(data, "examples"):
        if _caller(client, row.get("createdBy")):
            item = _identity(row.get("exampleId"), row.get("sourceKind"), row.get("label"))
            visible.append({**item, "stepCount": _count(row.get("stepCount"))})
    runs = [run for row in _rows(data, "runs") if (run := _own_run(client, row))]
    return {"examples": visible, "runs": runs, "partial": bool(data.get("problem"))}


def _render_examples(data: dict) -> str:
    lines = [f"{row['exampleId']} · {row['sourceKind']} · {row['label']}" for row in data["examples"]]
    for run in data["runs"]:
        state = run["jobResult"] or run["jobState"]
        lines.append(f"Intake {run['run']} · {run['exampleId']} · {state}")
    if data["partial"]:
        lines.append("Some example or run information is unavailable. Check workspace access.")
    return "\n".join(lines) or "No active examples or recent intake runs visible for this user."


def _workspace_sessions(client: Client, source: str | None, identifier: str | None = None) -> dict:
    params = None
    if identifier is not None:
        params = {"sourceKind": source, "sessionKey": hashlib.sha256(identifier.encode()).hexdigest()}
    data = client.get(_BASE + "/sessions", params=params)
    visible = []
    partial = bool(data.get("notes"))
    for row in _rows(data, "sessions"):
        kind, identifier = row.get("sourceKind"), row.get("sessionId")
        revision = row.get("sourceRevision")
        if (
            kind not in _WORKSPACE
            or not _identifier(identifier)
            or not isinstance(revision, str)
            or not re.fullmatch("[0-9a-f]{64}", revision)
        ):
            partial = True
            continue
        if source is not None and kind != source:
            continue
        item = {
            "sourceKind": kind,
            "sessionId": identifier,
            "turns": _count(row.get("turns")),
            "sourceRevision": revision,
        }
        for key in ("codingAgent", "model"):
            item[key] = row[key] if _identifier(row.get(key)) else None
        item["lastTime"] = row["lastTime"] if _identifier(row.get("lastTime"), _TIMESTAMP) else None
        visible.append(item)
    return {"sessions": visible, "partial": partial}


def sessions(args, client: Client) -> dict:
    return _workspace_sessions(client, args.source_kind)


def _selected(client: Client, kind: str, identifier: str) -> dict:
    lookup = _workspace_sessions(client, kind, identifier)
    matches = lookup["sessions"]
    if lookup["partial"] or len(matches) != 1 or matches[0]["sessionId"] != identifier:
        raise CliError("No unique authorized session for this source and ID. Refresh eval sessions.")
    return matches[0]


def _render_sessions(data: dict) -> str:
    lines = []
    for row in data["sessions"]:
        option = "--trace-id" if row["sourceKind"] == "agent_turns" else "--reviewed-session-id"
        turns = f"{row['turns']} turns" if row["turns"] is not None else "turn count unknown"
        lines.append(f"{option} {row['sessionId']} · {row['codingAgent'] or 'unknown harness'} · {turns}")
    if data["partial"]:
        lines.append("Some sessions are unavailable. Check workspace access.")
    return "\n".join(lines) or "No matching workspace sessions are visible."


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise CliError(_FORMAT)
    return obj


def _screen(value, depth=0) -> None:
    if depth > 64 or (isinstance(value, float) and not math.isfinite(value)):
        raise CliError(_FORMAT)
    if isinstance(value, dict):
        for key, item in value.items():
            if (
                _SENSITIVE.search(key)
                or _ASSIGNMENT.search(key)
                or (
                    _CREDENTIAL_KEY.search(key)
                    and item is not None
                    and not (isinstance(item, str) and _REDACTED.fullmatch(item))
                )
            ):
                raise CliError(_REDACT)
            _screen(item, depth + 1)
    elif isinstance(value, list):
        for item in value:
            _screen(item, depth + 1)
    elif isinstance(value, str):
        # Tool arguments and responses can themselves be JSON strings.
        if value.lstrip().startswith(("{", "[")):
            try:
                nested = json.loads(value, object_pairs_hook=_unique)
            except json.JSONDecodeError:
                pass
            else:
                _screen(nested, depth + 1)
                return
        if _SENSITIVE.search(value) or any(
            not _REDACTED.match(value, match.end()) for match in _ASSIGNMENT.finditer(value)
        ):
            raise CliError(_REDACT)


def _check_format(data: bytes, kind: str) -> int:
    try:
        text = data.decode("utf-8")
        if kind == "mlflow":
            trace = json.loads(text, object_pairs_hook=_unique)
            _screen(trace)
            container = trace.get("data", trace) if isinstance(trace, dict) else None
            spans = container.get("spans") if isinstance(container, dict) else None
            if not isinstance(spans, list) or not spans or not all(isinstance(s, dict) and s for s in spans):
                raise CliError(_FORMAT)
            return len(spans)
        records = 0
        found = False
        sessions = set()
        for line in text.split("\n"):
            if not line.strip():
                continue
            row = json.loads(line, object_pairs_hook=_unique)
            if not isinstance(row, dict):
                raise CliError(_FORMAT)
            _screen(row)
            records += 1
            event = row.get("type")
            if kind == "claude_code":
                if row.get("sessionId"):
                    sessions.add(row["sessionId"])
                message = row.get("message")
                if event in ("user", "assistant") and isinstance(message, dict) and message.get("content"):
                    found = True
            elif isinstance(row.get("payload"), dict):
                payload = row["payload"]
                if event == "session_meta" and payload.get("id"):
                    sessions.add(payload["id"])
                if event == "response_item" and payload.get("type") == "message" and payload.get("content"):
                    found = True
        if not found or len(sessions) > 1:
            raise CliError(_FORMAT)
        return records
    except (ValueError, TypeError, RecursionError):
        raise CliError(_FORMAT) from None


def _read_file(path: Path) -> bytes:
    # Open only a named regular export. Keep the reviewed bytes through
    # submission so replacement of the path cannot change what is sent.
    invalid = "Choose one regular .json, .jsonl or .txt export between 1 byte and 10 MiB."
    if path.suffix.lower() not in {".json", ".jsonl", ".txt"}:
        raise CliError(invalid, code=2)
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= _MAX_BYTES:
            raise CliError(invalid)
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        with os.fdopen(os.open(path, flags), "rb") as stream:
            current = os.fstat(stream.fileno())
            if not stat.S_ISREG(current.st_mode) or not os.path.samestat(info, current):
                raise CliError(invalid)
            data = stream.read(_MAX_BYTES + 1)
            if len(data) != info.st_size:
                raise CliError(invalid)
            return data
    except OSError:
        raise CliError(invalid) from None


def _check_available(client: Client, example_id: str) -> None:
    inventory = _inventory(client)
    if any(row.get("exampleId") == example_id for row in _rows(inventory, "examples")):
        raise CliError("That example ID is unavailable. Check eval examples before choosing another ID.")
    for row in _rows(inventory, "runs"):
        run = _own_run(client, row)
        if run and run["exampleId"] == example_id and run["jobState"] in _ACTIVE:
            raise CliError(f"An intake is active for this example. Check eval import-status {run['run']}.")


def _references_session(value: str, identifier: str) -> bool:
    """Mirror referencesSession in shared/benchmark-types.ts, including pre-upgrade aliases."""

    def normalize(text):
        return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")

    raw = identifier.strip().lower()
    old = re.sub(r"[^a-z0-9_-]+", "-", raw).lstrip("-_")
    old = re.sub("-+", "-", old)[:48]
    candidate = normalize(value)
    return value.lower() == raw or any(
        key
        and (
            candidate == key or re.sub(r"-\d+$", "", candidate) == key or (len(key) >= 4 and key in candidate)
        )
        for key in (normalize(raw), normalize(old))
    )


def import_session(args, client: Client) -> dict:
    example_id = "ex-" + uuid.uuid4().hex[:16] if args.example_id is None else args.example_id
    if not _identifier(example_id, _EXAMPLE):
        raise CliError(
            "Choose an example ID of 1–64 lowercase letters, digits, underscores or hyphens.", code=2
        )
    if (args.file is None) != (args.source_kind is None):
        raise CliError("Use --file and --source-kind together for a redacted export.", code=2)

    data = None
    source_id = selected = None
    if args.file is not None:
        kind = args.source_kind
        data = _read_file(args.file)
        selection = {
            "bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
            "records": _check_format(data, kind),
            "privacy": "Confirm you removed secrets and personal data. Other approvers can read the raw upload until cleanup.",
        }
    else:
        if args.trace_id is not None:
            kind, source_id = "agent_turns", args.trace_id
        else:
            kind, source_id = "session_review", args.reviewed_session_id
        if not _identifier(source_id):
            raise CliError("Use the exact workspace session ID from eval sessions.", code=2)
        if _references_session(example_id, source_id):
            raise CliError("Choose an unrelated example ID or omit --example-id for a random one.", code=2)
        selected = _selected(client, kind, source_id)
        selection = {
            **selected,
            "privacy": "Confirm you can share this workspace session. Intake redacts credentials but personal data may remain.",
        }

    identity = _identity(example_id, kind, args.label)
    _check_available(client, example_id)
    if data is not None and review.interactive(args) and not callable(getattr(client, "upload", None)):
        raise CliError("This client build does not support session uploads.")

    decision = review.review(
        args,
        "Register one session as a reusable benchmark example",
        {
            "workspaceId": client.workspace_id,
            "app": client.app,
            **identity,
            **selection,
            "work": "One cap-benchmark-intake Job. Compute cost unknown. No model calls.",
        },
        f"import {example_id}",
    )
    if decision is not None:
        return decision
    _check_available(client, example_id)
    if source_id is not None and _selected(client, kind, source_id) != selected:
        raise CliError("The session changed during review. Refresh eval sessions and review again.")

    try:
        if data is not None:
            response = client.upload(
                _BASE + "/upload",
                data,
                params={"example_id": example_id, "source_kind": kind, "label": args.label},
                headers={"Content-Type": "application/octet-stream", "X-CC-Action": "upload"},
            )
        else:
            response = client.post(
                _BASE + "/ingest",
                {
                    **identity,
                    "sourceSessionId": source_id,
                    "sourceRevision": selection["sourceRevision"],
                    "intakeRequestId": str(uuid.uuid4()),
                },
                headers={"X-CC-Action": "ingest"},
            )
    except HttpError as error:
        if 400 <= error.status < 500 and error.status != 408:
            raise
        raise CliError(_UNCERTAIN) from None
    except CliError:
        raise CliError(_UNCERTAIN) from None
    run = _count(response.get("run"))
    if not run or response.get("exampleId") != example_id:
        raise CliError(_UNCERTAIN)
    return {"state": "submitted", **identity, "run": run, "next": f"Check eval import-status {run}."}


def import_status(args, client: Client) -> dict:
    # The run endpoint checks access to the examples table. Independently
    # require the caller's matching recent intake before requesting output.
    inventory = _inventory(client)
    rows = [row for row in _rows(inventory, "runs") if row.get("run") == args.run]
    intake = _own_run(client, rows[0]) if len(rows) == 1 else None
    if not intake:
        raise CliError("Could not verify this run in your recent intake history. Check eval examples.")
    detail = client.get(f"{_BASE}/runs/{args.run}")
    job = _job(detail)
    if job["run"] != args.run:
        raise CliError(_INVALID)
    result = {**intake, **job, "state": "unconfirmed", "next": "Check eval examples before importing again."}
    if job["jobState"] in _ACTIVE:
        return {**result, "state": "running", "next": f"Check eval import-status {args.run} again later."}
    if job["jobState"] == "UNKNOWN":
        return result
    if job["jobState"] != "TERMINATED" or job["jobResult"] != "SUCCESS":
        if job["jobResult"] in (None, "UNKNOWN") and job["jobState"] == "TERMINATED":
            return result
        return {**result, "state": "failed"}

    summary = detail.get("intakeSummary")
    examples = [row for row in _rows(inventory, "examples") if row.get("exampleId") == intake["exampleId"]]
    if (
        not isinstance(summary, dict)
        or detail.get("error")
        or len(examples) != 1
        or not _caller(client, examples[0].get("createdBy"))
        or any(
            summary.get(key) != intake[key] or examples[0].get(key) != intake[key]
            for key in ("exampleId", "sourceKind", "label")
        )
        or not _count(summary.get("stepCount"))
        or _count(summary.get("stepCount")) != _count(examples[0].get("stepCount"))
    ):
        return result
    return {
        **result,
        "state": "registered",
        "stepCount": _count(summary.get("stepCount")),
        "next": "Review the example in Studio.",
    }
