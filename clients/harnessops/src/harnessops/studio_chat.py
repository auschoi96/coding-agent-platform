"""Studio's narrow assistant protocol. History contains text, never actionable proposals."""

import math
import re
from dataclasses import dataclass, field

from .errors import CliError, safe_text
from .intake import check_text
from .review import study_id
from .transport import HttpError

_ASSISTANT = "/api/cc/assistant"
_BAD_SESSION = "Could not verify the linked conversation. Reopen the study and check your access."
_INTERRUPTED = (
    "Studio did not return one complete, matching reply. No proposal was accepted. "
    "Check the saved conversation and usage before requesting another paid turn."
)
_CHANGED = "The conversation changed. Reopen the study before sending or saving."
_BAD_SUITE = "Could not verify the current benchmark for this user and workspace. Check the suite library."
DISABLED = "Studio chat is disabled or unavailable. Use eval list or eval status to inspect saved work."


def studio_enabled(client) -> bool:
    features = getattr(client, "features", ())
    return isinstance(features, (list, tuple, set, frozenset)) and "studio" in features


def _identifier(value) -> bool:
    return (
        isinstance(value, str)
        and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", value) is not None
        and safe_text(value) == value
    )


@dataclass(frozen=True)
class Message:
    id: str
    role: str
    text: str = field(repr=False)


def _message(row, role: str) -> Message:
    if (
        not isinstance(row, dict)
        or row.get("role") != role
        or not _identifier(row.get("id"))
        or not isinstance(row.get("text"), str)
    ):
        raise CliError(_BAD_SESSION)
    return Message(row["id"], role, row["text"])


@dataclass(frozen=True)
class Conversation:
    session_id: str
    messages: tuple[Message, ...]
    history_version: str | None = field(default=None, repr=False)

    def recheck(self, client) -> None:
        if load_conversation(client, self.session_id) != self:
            raise CliError(_CHANGED)


def load_conversation(client, session_id: str) -> Conversation:
    if not _identifier(session_id):
        raise CliError(_BAD_SESSION)
    check_text(session_id)
    data = client.get(f"{_ASSISTANT}/sessions/{session_id}")
    rows = data.get("messages")
    if data.get("sessionId") != session_id or not isinstance(rows, list) or not rows or len(rows) % 2:
        raise CliError(_BAD_SESSION)
    messages = tuple(_message(row, "assistant" if i % 2 else "user") for i, row in enumerate(rows))
    if len({m.id for m in messages}) != len(messages):
        raise CliError(_BAD_SESSION)
    version = data.get("historyVersion")
    if "historyVersion" in data and (not isinstance(version, str) or not re.fullmatch("[0-9a-f]{64}", version)):
        raise CliError(_BAD_SESSION)
    return Conversation(session_id, messages, version)


@dataclass(frozen=True)
class Turn:
    reply: Message
    cost: str
    conversation: Conversation | None
    proposal: dict | None = field(repr=False)


def _cost(usage) -> str:
    if isinstance(usage, dict) and usage.get("priceStatus") == "fitted":
        cost = usage.get("estimatedUsd")
        if type(cost) in (int, float) and 0 <= cost < 1e12 and math.isfinite(cost):
            return f"Estimated cost USD {cost:.6g}"
    return "Cost unknown"


def _receive(events, expected_id: str | None, proposal_type: str | None):
    # server/assistant/routes.ts emits the validated tool result immediately
    # before done. Buffer it through EOF, including errors after a done event.
    session_id = done = proposal = None
    for event in events:
        if not isinstance(event, dict) or done is not None:
            raise CliError(_INTERRUPTED)
        kind = event.get("type")
        if session_id is None:
            session_id = event.get("sessionId")
            if kind != "session" or not _identifier(session_id) or (expected_id and session_id != expected_id):
                raise CliError(_INTERRUPTED)
            check_text(session_id)
        elif kind == "error" and event.get("status") in (401, 403, 409, 429):
            # Transport strips untrusted error text. Preserve the same actionable
            # status whether the server refused before or after flushing headers.
            raise HttpError(event["status"])
        elif kind == "done":
            if event.get("sessionId") != session_id:
                raise CliError(_INTERRUPTED)
            done = event
        elif proposal_type and kind == proposal_type:
            if proposal is not None or not isinstance(event.get("proposal"), dict):
                raise CliError(_INTERRUPTED)
            proposal = event["proposal"]
        elif kind not in ("delta", "usage", "tool"):
            # Includes error, a second session, general admin drafts, file
            # proposals and proposals from the wrong Studio context.
            raise CliError(_INTERRUPTED)
    if done is None:
        raise CliError(_INTERRUPTED)
    message = done.get("message")
    reply = _message(message, "assistant")
    if message.get("pendingDrafts") or message.get("studyProposals") or not (reply.text.strip() or proposal):
        raise CliError(_INTERRUPTED)
    return session_id, reply, _cost(done.get("usage")), proposal


def send_turn(client, payload: dict, previous: Conversation | None) -> Turn:
    if not studio_enabled(client):
        raise CliError(DISABLED)
    expected = previous.session_id if previous else None
    if payload.get("sessionId") != expected:
        raise CliError(_BAD_SESSION)
    if previous:
        # Bind the POST to the verified GET even if another client writes
        # between the final preflight and the server's history read.
        payload = {**payload, "expectedLastMessageId": previous.messages[-1].id}
        if previous.history_version:
            payload["expectedHistoryVersion"] = previous.history_version
    proposal_type = None
    if "studySuite" not in payload:
        proposal_type = (
            "study_intake_proposal" if payload["pageContext"]["studio"] == "new" else "study_step_proposal"
        )
    try:
        session_id, reply, cost, proposal = _receive(
            client.stream(f"{_ASSISTANT}/chat", payload), expected, proposal_type
        )
    except CliError as error:
        if getattr(error, "status", None) == 400:
            raise CliError(
                "Studio refused this turn. Check the text, document, workspace restrictions and access to "
                "each active example before trying again."
            ) from None
        if getattr(error, "status", None) in (401, 403, 409, 429):
            raise
        raise CliError(_INTERRUPTED) from None

    # The server saves AFTER done, and a failed save still ends the SSE stream
    # normally. Confirm the whole previous conversation and this exact new pair.
    try:
        saved = load_conversation(client, session_id)
    except CliError:
        saved = None
    if (
        saved is None
        or saved.messages[:-2] != (previous.messages if previous else ())
        or saved.messages[-2].text != payload["message"]
        or saved.messages[-1] != reply
    ):
        return Turn(reply, cost, None, None)
    return Turn(reply, cost, saved, proposal)


def suite_reference(client, name: str) -> dict:
    """Pin a single current, ready version. The chat route rechecks it for each turn."""
    data = client.get(f"/api/cc/benchmarks/suites/{study_id(name)}/versions")
    scope = data.get("scope")
    versions = data.get("versions")
    if (
        data.get("suiteName") != name
        or not isinstance(scope, dict)
        or scope.get("workspaceId") != client.workspace_id
        or not isinstance(scope.get("user"), str)
        or scope["user"].lower() != client.user
        or not isinstance(versions, list)
    ):
        raise CliError(_BAD_SUITE)
    if data.get("readiness") != "ready":
        raise CliError(
            "This benchmark is unavailable for chat. Check its proof and quality in the suite library."
        )
    current = [v for v in versions if isinstance(v, dict) and v.get("current") is True]
    if len(current) != 1:
        raise CliError(_BAD_SUITE)
    digests = {
        "suiteUid": data.get("suiteUid"),
        "reviewDigest": data.get("reviewDigest"),
        "versionDigest": current[0].get("versionDigest"),
    }
    if not all(isinstance(v, str) and re.fullmatch("[0-9a-f]{64}", v) for v in digests.values()):
        raise CliError(_BAD_SUITE)
    return {"suiteName": name, **digests}
