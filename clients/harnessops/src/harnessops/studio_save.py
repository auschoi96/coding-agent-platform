"""One reviewed create or append. No lock, preparation or launch endpoints."""

import json
import re

from .errors import CliError
from .intake import check_text
from .review import checked_study, review, study_id
from .studio_chat import Conversation
from .studio_design import FIELDS, Draft, same

STUDIES = "/api/cc/studies"
_STALE = (
    "The study changed. Reopen it with studio resume and review the latest revision."
)


def recheck_study(client, study: dict) -> None:
    target = study_id(study["study_id"])
    latest = checked_study(
        client.get(f"{STUDIES}/{target}"), target, study["revision_num"]
    )
    if not same(latest, study):
        raise CliError(_STALE)


def _diff(path, before, after):
    if same(before, after):
        return
    if (
        isinstance(before, dict)
        and isinstance(after, dict)
        and before.keys() == after.keys()
    ):
        for key in after:
            yield from _diff(f"{path}.{key}", before[key], after[key])
    elif (
        isinstance(before, list)
        and isinstance(after, list)
        and len(before) == len(after)
    ):
        for i, (old, new) in enumerate(zip(before, after, strict=True)):
            yield from _diff(f"{path}[{i}]", old, new)
    else:
        yield {"field": path, "before": before, "after": after}


def _matches_receipt(row, study, payload, draft, client) -> bool:
    if (
        not isinstance(row, dict)
        or row.get("study_id") != draft.study_id
        or type(row.get("revision_num")) is not int
        or row["revision_num"] != draft.revision + 1
        or not isinstance(row.get("owner_user"), str)
        or row["owner_user"].lower() != client.user
        or row.get("status") != (study["status"] if study else "draft")
    ):
        return False
    if study:
        expected = {**study, **payload}
    else:
        expected = {
            **payload,
            **payload.get("design", {}),
            "current_step": 3 if "design" in payload else 1,
        }
        # initialWorkflowDesign assigns the environment-specific suite path on create.
        if "design" in payload and isinstance(row.get("claims_matrix"), dict):
            suite = row["claims_matrix"].get("suite_name")
            if isinstance(suite, str) and re.fullmatch(
                rf"envs/[A-Za-z0-9_-]+/suites/{re.escape(draft.study_id)}\.yaml", suite
            ):
                expected["claims_matrix"] = {
                    **expected["claims_matrix"],
                    "suite_name": suite,
                }
    keys = (
        "current_step",
        "assistant_session_id",
        "subject",
        "value_card_digest",
        "study_lock_digest",
        *FIELDS.values(),
    )
    return all(same(row.get(k), expected.get(k)) for k in keys)


def save_draft(
    args, client, study: dict | None, draft: Draft, conversation: Conversation | None
) -> dict:
    target = study_id(draft.study_id)
    check_text(target)
    path = STUDIES
    if study is None:
        if draft.revision or draft.step != 1 or not conversation:
            raise CliError("Verify the conversation before creating this design.")
        payload = {
            "study_id": target,
            **draft.changes,
            "subject": {**draft.changes["subject"], "redaction_checked": True},
            "assistant_session_id": conversation.session_id,
        }
        label = "Confirm the subject and examples are safe to share and create this editable draft. Nothing will run."
        details = payload
        phrase = f"create {target}"
    else:
        if study["study_id"] != target or study["revision_num"] != draft.revision:
            raise CliError(_STALE)
        path += f"/{target}/revisions"
        patch = dict(draft.changes)
        if study["status"] == "card_locked":
            patch["current_step"] = 6 if "claims_matrix" in patch else 5
        elif draft.step in (2, 3):
            patch["current_step"] = 3
        if conversation and not study.get("assistant_session_id"):
            patch["assistant_session_id"] = conversation.session_id
        elif conversation and study["assistant_session_id"] != conversation.session_id:
            raise CliError(_STALE)
        payload = {"expected_revision": draft.revision, **patch}
        details = {
            "study_id": target,
            "expected_revision": draft.revision,
            "changes": [
                change for k, v in patch.items() for change in _diff(k, study.get(k), v)
            ],
        }
        label = (
            "Save this revision only. Installed benchmarks and locks stay unchanged."
        )
        phrase = f"save {target} r{draft.revision}"
    check_text(json.dumps(details, ensure_ascii=False, allow_nan=False))
    decision = review(args, label, details, phrase)
    if decision:
        return decision

    # Re-read after the decision, before the single write. The service still
    # enforces uniqueness or expected_revision inside its own write lock.
    if conversation:
        conversation.recheck(client)
    if study:
        recheck_study(client, study)
    uncertain = f"Could not verify the save. Check studio resume {target} before repeating the action."
    try:
        response = client.post(path, payload)
    except CliError as error:
        if getattr(error, "status", None) == 409:
            raise CliError(
                f"Study ID or revision conflict. Check studio resume {target} before editing."
            ) from None
        if getattr(error, "status", None) in (400, 401, 403, 429):
            raise
        raise CliError(uncertain) from None
    if not _matches_receipt(response.get("study"), study, payload, draft, client):
        raise CliError(uncertain)
    return {
        "state": "saved" if study else "created",
        "studyId": target,
        "revision": draft.revision + 1,
    }
