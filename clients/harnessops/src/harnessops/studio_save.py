"""One reviewed create or append. No lock, preparation or launch endpoints."""

import json
import re

from .errors import CliError
from .intake import check_text
from .review import checked_study, review, study_id
from .studio_chat import Conversation
from .studio_design import FIELDS, Draft, same
from .studio_setup import bind_setup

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
                rf"envs/[a-z][a-z0-9-]{{0,31}}/suites/{re.escape(draft.study_id)}\.yaml",
                suite,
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


def edited_benchmark(study, patch):
    """Keep edited work out of the suite attached to the source study."""
    matrix = study.get("claims_matrix") or {}
    source = matrix.get("suite_name")
    if not source or (matrix.get("reused_suite") or source) != source:
        return None
    # Copies predating reused_suite still refer to the original study's files.
    match = re.fullmatch(
        r"envs/([a-z][a-z0-9-]{0,31})/suites/([a-z0-9][a-z0-9_-]{0,63})\.yaml", source
    )
    if not matrix.get("reused_suite") and (not match or match[2] == study["study_id"]):
        return None
    target = patch.get("claims_matrix", matrix)
    if (
        same(target.get("rows"), matrix.get("rows"))
        and same(patch.get("metrics", study.get("metrics")), study.get("metrics"))
        and same(
            (patch.get("value_card", study.get("value_card")) or {}).get("claims"),
            (study.get("value_card") or {}).get("claims"),
        )
    ):
        return None
    if not match:
        raise CliError("Create a new study to change the cases in a supplied suite.")
    fresh = f"envs/{match[1]}/suites/{study_id(study['study_id'])}.yaml"
    if fresh == source:
        raise CliError("Choose a new study ID for changed cases.")
    rows = [
        {k: v for k, v in row.items() if k != "proof_status"} for row in target["rows"]
    ]
    return {"rows": rows, "suite_name": fresh, "reused_suite": source}


def check_revision_work(client, study):
    """A new revision cannot recover submissions from the current journal."""
    matrix = study.get("claims_matrix") or {}
    if study.get("status") != "card_locked" or not matrix.get("rows"):
        return
    sid = study_id(study["study_id"])
    rev = study["revision_num"]
    path = f"{STUDIES}/{sid}"
    blocked = (
        f"Keep revision {rev} open. Check eval cases {sid}, finish verification "
        f"and use eval install {sid} on this revision before saving changes."
    )
    try:
        activity = client.get(path + "/experience")
    except CliError:
        raise CliError(f"Could not verify saved activity. {blocked}") from None
    operations = activity.get("operations")
    if (
        not same(activity.get("study"), study)
        or not isinstance(operations, list)
        or not isinstance(activity.get("pendingRuns"), list)
        or any(
            not isinstance(op, dict)
            or op.get("studyId") != sid
            or type(op.get("revision")) is not int
            or op["revision"] != rev
            or op.get("command") not in ("prepare", "prove")
            or op.get("status")
            not in (
                "running",
                "paused",
                "ready",
                "submitted",
                "failed",
                "cancelled",
                "reconcile",
            )
            or not isinstance(op.get("tasks"), list)
            for op in operations
        )
    ):
        raise CliError(_STALE)
    if any(op["status"] == "running" for op in operations):
        raise CliError(
            f"Work is active on revision {rev}. Follow it with eval watch {sid} before saving."
        )
    if activity.get("pendingUploads"):
        raise CliError(
            f"Review the interrupted upload with eval recover {sid}. {blocked}"
        )
    if not activity["pendingRuns"] and not any(
        op["tasks"]
        or op["command"] == "prove"
        or op["status"] in ("paused", "reconcile")
        for op in operations
    ):
        return
    # pendingRuns are submission references, including already installed work.
    # Only the service's checked installation can release the revision.
    try:
        detail = client.get(path, params={"benchmark": 1})
    except CliError:
        raise CliError(blocked) from None
    if not same(checked_study(detail, sid, rev), study):
        raise CliError(_STALE)
    benchmark = detail.get("benchmark")
    if (
        not isinstance(benchmark, dict)
        or benchmark.get("state") != "ready"
        or not isinstance(benchmark.get("installed"), list)
        or not all(isinstance(name, str) for name in benchmark["installed"])
        or sorted(benchmark["installed"])
        != sorted(row["task_slug"] for row in matrix["rows"])
    ):
        raise CliError(blocked)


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
        check_revision_work(client, study)
        path += f"/{target}/revisions"
        patch = dict(draft.changes)
        fork = edited_benchmark(study, patch)
        if fork:
            patch["claims_matrix"] = fork
        if draft.step in (6, 7):
            patch["current_step"] = 7
        elif study["status"] == "card_locked":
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
            "Save this edit under a new suite path. Prepare and prove it separately. The source suite stays unchanged."
            if fork
            else "Save this revision only. Installed benchmarks and locks stay unchanged."
        )
        if "environment" in patch or "arms_plan" in patch:
            label += " This setup grants no access and starts no work. Runtime permissions remain unverified."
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
        if not same(bind_setup(client, study, draft).changes, draft.changes):
            raise CliError(_STALE)
        check_revision_work(client, study)
    uncertain = f"Could not verify the save. Check studio resume {target} before repeating the action."
    try:
        response = client.post(path, payload)
    except CliError as error:
        if getattr(error, "status", None) == 409:
            if study and study["status"] == "card_locked":
                check_revision_work(client, study)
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
