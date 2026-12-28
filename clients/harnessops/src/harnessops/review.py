"""One explicit decision at a time. Untrusted data cannot supply the answer."""

import json
import re
import sys

from .errors import CliError, safe_text
from .reader_plan import CONTROLLED_QUERY_NOTICE


def study_id(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(
        r"[a-z0-9][a-z0-9_-]{0,63}", value
    ):
        raise CliError("Expected a study ID. Check eval list.", code=2)
    return value


def checked_study(detail: dict, expected_id: str, revision: int | None = None) -> dict:
    study = detail.get("study")
    if (
        detail.get("canEdit") is not True
        or not isinstance(study, dict)
        or study.get("study_id") != expected_id
        or type(study.get("revision_num")) is not int
        or study["revision_num"] < 1
        or revision is not None
        and study["revision_num"] != revision
    ):
        raise CliError(
            "The editable study or revision changed. Refresh the study and review it again."
        )
    return study


def interactive(args) -> bool:
    return (
        not args.non_interactive
        and args.format == "text"
        and not getattr(args, "preview", False)
    )


def review(args, label: str, details: dict, phrase: str, attestation: str = "") -> dict | None:
    """Return a non-executable review in automation. Never persist confirmation credentials."""
    if not interactive(args):
        return {
            "state": "review",
            "action": label,
            "review": details,
            "next": "Review in an interactive terminal to continue.",
        }
    if attestation:
        phrase += " " + attestation
    print(label, file=sys.stderr)
    # JSON escaping also prevents terminal controls, direction overrides and fake prompts.
    print(
        _review_json(details),
        file=sys.stderr,
    )
    print(
        f"Type {phrase!r} to continue, or press Enter to stop.",
        file=sys.stderr,
        flush=True,
    )
    try:
        response = input()
        if (response if attestation else response.strip()) == phrase:
            return None
    except EOFError:
        pass
    return {"state": "declined", "action": label}


def _review_json(details):
    # Keep the shared notice readable without unescaping arbitrary terminal input.
    text = json.dumps(details, allow_nan=False, indent=2, ensure_ascii=True)
    return text.replace(json.dumps(CONTROLLED_QUERY_NOTICE)[1:-1], CONTROLLED_QUERY_NOTICE)


def render_decision(result: dict) -> str:
    if result.get("state") == "declined":
        return "Stopped at review."
    return _review_json(result)


def text_field(value) -> str:
    if not isinstance(value, str) or not value.strip():
        raise CliError("Missing information in the review. Reopen the study.")
    return safe_text(value)
