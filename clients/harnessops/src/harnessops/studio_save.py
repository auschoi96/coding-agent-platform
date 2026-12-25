"""One reviewed create or append. No lock, preparation or launch endpoints."""

import json
import re
from copy import deepcopy

from .errors import CliError
from .intake import check_text
from .review import checked_study, interactive, review, study_id
from .studio_chat import Conversation
from .studio_design import (
    FIELDS,
    Draft,
    SourceReviewRequired,
    needs_source_review,
    same,
)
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
    if not same(latest, study) or latest.get("owner_user", "").lower() != client.user:
        raise CliError(_STALE)


def _reviewable_subject(subject) -> bool:
    if not isinstance(subject, dict) or set(subject) - {
        "example_ids",
        "example_source",
        "subject_kind",
        "subject_ref",
        "redaction_checked",
        "byo_runtime",
    }:
        return False
    ids = subject.get("example_ids")
    ref = subject.get("subject_ref")
    return (
        subject.get("redaction_checked", False) is False
        and ("subject_kind" not in subject or isinstance(subject["subject_kind"], str))
        and ("byo_runtime" not in subject or isinstance(subject["byo_runtime"], dict))
        and isinstance(ids, list)
        and all(isinstance(v, str) and v and v == v.strip() for v in ids)
        and len(ids) == len(set(ids))
        and (
            "example_source" not in subject
            or (bool(ids) and subject["example_source"] == "summary")
        )
        and (ref is None or (isinstance(ref, str) and ref == ref.strip()))
        and bool(ref or ids)
    )


def review_source(
    args, client, study: dict, conversation: Conversation | None
) -> dict | None:
    """Confirm only the existing subject. Reload the saved revision before editing."""
    study = deepcopy(study)
    target = study_id(study["study_id"])
    revision = study["revision_num"]
    subject = study.get("subject")
    if (
        not interactive(args)
        or type(revision) is not int
        or revision < 1
        or study.get("status") != "draft"
        or any(
            study.get(k) is not None
            for k in (
                "value_card_digest",
                "card_locked_by",
                "card_locked_at",
                "study_lock_digest",
                "study_locked_by",
                "study_locked_at",
            )
        )
        or not isinstance(study.get("owner_user"), str)
        or study["owner_user"].lower() != client.user
        or "assistant_session_id" not in study
        or study["assistant_session_id"]
        != (conversation.session_id if conversation else None)
        or not _reviewable_subject(subject)
    ):
        raise CliError(
            "Could not verify the existing source for this draft. Reopen the study."
        )
    details = {"study_id": target, "expected_revision": revision, "subject": subject}
    check_text(json.dumps(details, ensure_ascii=False, allow_nan=False))
    decision = review(
        args,
        "Confirm this source and the listed examples are authorized and redacted. "
        "Save only the source review. Edits, locks and paid turns remain separate.",
        details,
        f"review source {target} r{revision}",
    )
    if decision:
        return None

    if conversation:
        conversation.recheck(client)
    recheck_study(client, study)
    path = f"{STUDIES}/{target}"
    reviewed = {**subject, "redaction_checked": True}
    # SQL formats created_at differently from the append receipt. All other
    # fields, including a null conversation link, must survive unchanged.
    expected = {**study, "revision_num": revision + 1, "subject": deepcopy(reviewed)}
    expected.pop("created_at", None)

    def matches(row):
        return isinstance(row, dict) and same(
            {k: v for k, v in row.items() if k != "created_at"}, expected
        )

    uncertain = f"Could not verify the source review. Check studio resume {target} before editing."
    receipt = _post(
        client,
        path + "/revisions",
        {"expected_revision": revision, "subject": reviewed},
        study,
        target,
    )
    if not matches(receipt):
        raise CliError(uncertain)
    try:
        saved = checked_study(client.get(path), target, revision + 1)
    except CliError:
        raise CliError(uncertain) from None
    if not matches(saved) or saved["owner_user"].lower() != client.user:
        raise CliError(uncertain)
    return saved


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
        or "assistant_session_id" not in row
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
        or op["status"] == "reconcile"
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
    if needs_source_review(study):
        raise SourceReviewRequired()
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
    row = _post(client, path, payload, study, target)
    if not _matches_receipt(row, study, payload, draft, client):
        raise CliError(
            f"Could not verify the save. Check studio resume {target} before repeating the action."
        )
    return {
        "state": "saved" if study else "created",
        "studyId": target,
        "revision": draft.revision + 1,
    }


def _post(client, path, payload, study, target):
    """Submit a single reviewed write without retrying an uncertain outcome."""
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
        raise CliError(
            f"Could not verify the save. Check studio resume {target} before repeating the action."
        ) from None
    return response.get("study") if isinstance(response, dict) else None
