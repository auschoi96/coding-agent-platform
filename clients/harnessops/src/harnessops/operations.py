"""Preparation, recovery and scoped verification of one revision of a benchmark."""

import re
import sys
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
from functools import partial

from .design import benchmark, design_file, path_for
from .errors import CliError
from .review import render_decision, review, study_id

_CHANGED = "The study or its activity changed. Reopen the study before continuing."
_UNCERTAIN = "Could not confirm the outcome. Inspect saved activity before continuing."
_DIGEST = re.compile(r"[0-9a-f]{64}")
_UPLOAD = re.compile(r"stg-[0-9a-f]{24}")
_PROOF = re.compile(r"proof-[0-9a-f]{20}-[0-9a-f]{32}")
_MAX_READS = 3


def register(subparsers):
    for name, handler, title in (
        (
            "prepare",
            prepare,
            "Prepare missing cases in the workspace under bounded consent",
        ),
        (
            "recover",
            recover,
            "Review and reconnect a verified upload without a new model call",
        ),
        (
            "cases",
            cases,
            "Inspect saved cases, proof outcomes and files for a selected case",
        ),
        ("prove", prove, "Verify the reviewed cases with the existing broker"),
        ("correct", correct, "Save a corrected copy for one failed case"),
        (
            "cancel",
            cancel,
            "Stop new steps in the active preparation or proof submission",
        ),
    ):
        p = subparsers.add_parser(name, help=title)
        p.add_argument("study_id", type=study_id)
        p.set_defaults(handler=handler, render=render_decision)
        if name != "cases":
            p.add_argument("--preview", action="store_true")
        if name == "prepare":
            p.add_argument(
                "--replace-unconfirmed",
                type=study_id,
                metavar="CASE",
                help="Replace one incomplete upload with one draft and up to one repair. No custom time limit.",
            )
            p.add_argument(
                "--minutes",
                type=int,
                help="Limit background drafting to 1–59 minutes (default 55). Unavailable with --replace-unconfirmed.",
            )
            p.add_argument(
                "--no-repair",
                action="store_true",
                help="Disable the one allowed repair per case. Unavailable with --replace-unconfirmed.",
            )
            p.add_argument(
                "--retry-interrupted",
                action="store_true",
                help="Include possible previously billed drafts",
            )
        if name in ("prepare", "prove"):
            p.add_argument(
                "--case",
                dest="only",
                type=study_id,
                action="append",
                metavar="CASE",
                help=(
                    "Verify only these cases after all cases are prepared or installed. "
                    "Repeat for more cases. Resume interrupted proofs before reviewing new cases separately."
                    if name == "prove"
                    else "Select by case ID. Repeatable."
                ),
            )
        if name in ("correct", "cases"):
            p.add_argument("--case", type=study_id, required=name == "correct")
        if name == "correct":
            p.add_argument(
                "--edits",
                required=True,
                help="JSON object mapping editable example paths to new text",
            )
        if name == "recover":
            p.add_argument(
                "--upload",
                action="append",
                help="CASE=STAGING_ID from eval cases. Repeatable.",
            )


def _require(condition):
    if not condition:
        raise CliError(_CHANGED)


def _matches(op, study):
    return (
        isinstance(op, dict)
        and op.get("studyId") == study["study_id"]
        and op.get("revision") == study["revision_num"]
        and _DIGEST.fullmatch(op.get("operationId", ""))
        and type(op.get("version")) is int
        and op["version"] > 0
    )


def _reference(raw, proof=False):
    _require(
        isinstance(raw, dict)
        and _UPLOAD.fullmatch(raw.get("stagingId", ""))
        and _DIGEST.fullmatch(raw.get("taskChecksum", ""))
    )
    ref = {
        "taskSlug": study_id(raw["taskSlug"]),
        "stagingId": raw["stagingId"],
        "taskChecksum": raw["taskChecksum"],
    }
    if proof:
        _require(
            _PROOF.fullmatch(raw.get("proofId", ""))
            and type(raw.get("run")) is int
            and 0 < raw["run"] < 2**53
        )
        ref.update(proofId=raw["proofId"], run=raw["run"])
    return ref


def _receipts(snapshot, sid):
    study = snapshot.get("study")
    _require(
        isinstance(study, dict)
        and study.get("study_id") == sid
        and study.get("status") == "card_locked"
        and type(study.get("revision_num")) is int
        and study["revision_num"] > 0
        and _DIGEST.fullmatch(study.get("value_card_digest", ""))
        and isinstance(snapshot.get("operations"), list)
    )
    names = _names(study)
    prepared, submitted, corrections = {}, {}, {}
    # The server orders operations newest first. A correction points to the
    # exact failed proof it supersedes. An arbitrary mismatch never frees a slot.
    for op in snapshot["operations"]:
        _require(_matches(op, study) and op.get("command") in ("prepare", "prove"))
        for raw in op["tasks"]:
            proving = op["command"] == "prove"
            ref = _reference(raw, proving)
            name = ref["taskSlug"]
            _require(name in names)
            if proving:
                submitted.setdefault(name, ref)
            elif name not in prepared:
                prepared[name] = ref
                if op.get("corrects"):
                    old = _reference(op["corrects"], True)
                    _require(
                        len(op["tasks"]) == 1
                        and old["taskSlug"] == name
                        and op["status"] == "ready"
                        and old["stagingId"] != ref["stagingId"]
                        and old["taskChecksum"] != ref["taskChecksum"]
                    )
                    corrections[name] = old
    for name, old in corrections.items():
        _require(
            any(
                op["command"] == "prove" and old in op["tasks"]
                for op in snapshot["operations"]
            )
        )
        if submitted.get(name) == old:
            del submitted[name]
    for name, proof in submitted.items():
        _require(_reference(proof) == prepared.get(name))
    return study, prepared, submitted


def load_preparation(client, study_id: str) -> tuple[dict, dict, dict]:
    return _receipts(client.get(path_for(study_id) + "/experience"), study_id)


def _names(study):
    names = [study_id(row["task_slug"]) for row in study["claims_matrix"]["rows"]]
    _require(names and len(names) == len(set(names)))
    return names


def _latest(snapshot, kind):
    return next((op for op in snapshot["operations"] if op["command"] == kind), None)


def _idle(snapshot):
    if any(op["status"] == "running" for op in snapshot["operations"]):
        raise CliError(
            "Already working. Follow progress with eval watch or stop new dispatches with eval cancel."
        )


def _selected(eligible, args):
    names = args.only or eligible
    if not names or len(set(names)) != len(names) or not set(names) <= set(eligible):
        raise CliError(
            "No matching unsubmitted cases. Check eval cases and eval status."
        )
    return names


def _send(client, study, command, previous=None):
    payload = {"revision": study["revision_num"], "command": command}
    headers = {"Prefer": "respond-async"}
    if previous:
        payload["resumeFrom"] = previous["operationId"]
    if command["kind"] == "prepare":
        payload["checkpoint"] = 1
        headers["X-CAP-Checkpoint"] = "1"
    result = client.post(
        path_for(study["study_id"]) + "/operations", payload, headers=headers
    )
    op = result.get("operation")
    if (
        not _matches(op, study)
        or op.get("command") != command["kind"]
        or type(result.get("replayed")) is not bool
    ):
        raise CliError(_UNCERTAIN)
    return {
        "studyId": study["study_id"],
        "revision": op["revision"],
        "operation": op["operationId"],
        "state": op["status"],
        "replayed": result["replayed"],
        "next": f"eval watch {study['study_id']}",
    }


def _approval(study):
    return {
        "study": study["study_id"],
        "revision": study["revision_num"],
        "criteriaDigest": study["value_card_digest"],
    }


def _question_updates(snapshot, submitted):
    updates = {}
    if "questionUpdates" not in snapshot:
        return updates
    _require(isinstance(snapshot["questionUpdates"], list) and 1 <= len(snapshot["questionUpdates"]) <= 25)
    rows = {row["task_slug"]: row for row in snapshot["study"]["claims_matrix"]["rows"]}
    for update in snapshot.get("questionUpdates", []):
        _require(isinstance(update, dict) and set(update) == {"proof", "proposedChecksum"})
        proof = _reference(update["proof"], True)
        name = proof["taskSlug"]
        digest = update["proposedChecksum"]
        _require(
            name not in updates and proof == update["proof"] == submitted.get(name)
            and rows.get(name, {}).get("protected_answer")
            and isinstance(digest, str) and _DIGEST.fullmatch(digest)
            and digest != proof["taskChecksum"]
        )
        updates[name] = digest
    return updates


def prepare(args, client):
    replacement = getattr(args, "replace_unconfirmed", None)
    if replacement and (args.minutes is not None or args.no_repair):
        raise CliError(
            "--replace-unconfirmed cannot use --minutes or --no-repair. "
            "A replacement allows one draft and up to one repair for that case, with no custom time limit.",
            code=2,
        )
    minutes = 55 if args.minutes is None else args.minutes
    if not 1 <= minutes <= 59:
        raise CliError("Choose a duration from 1 to 59 minutes.", code=2)
    sid = args.study_id
    pinned, installed = benchmark(client, sid)
    if len(installed) == len(_names(pinned)):
        return {
            "state": "installed",
            "provenCases": len(installed),
            "next": f"eval seal {sid}",
        }
    snapshot = client.get(path_for(sid) + "/experience")
    study, prepared, submitted = _receipts(snapshot, sid)
    _require(_approval(pinned) == _approval(study))
    _idle(snapshot)
    updates = _question_updates(snapshot, submitted)
    if updates:
        _require(not replacement and not args.retry_interrupted and not args.no_repair and args.minutes is None)
        names = _selected([n for n in updates if n not in installed], args)
        pause = review(
            args, "Studio mislabeled a public source checksum. Save copies with the corrected label.",
            {
                **_approval(study),
                "cases": names,
                "scope": "Preserve all questions, original files and checks. No model, Sandbox or access change. Verify copies separately.",
            },
            "update " + str(len(names)) + " cases",
        )
        if pause:
            return pause
        for name in names:
            _save_correction(client, study, submitted[name], {"proposedChecksum": updates[name]})
            print(f"Updated {name} · fresh verification required", file=sys.stderr, flush=True)
        return {"state": "saved", "studyId": sid, "cases": names, "next": f"eval prove {sid}"}
    if submitted or _latest(snapshot, "prove"):
        raise CliError(
            "Verification already began. Inspect the proof results with eval cases."
        )
    if replacement:
        previous = _latest(snapshot, "prepare")
        if (
            not previous
            or args.only
            or replacement not in snapshot.get("replaceableDrafts", [])
            or replacement in installed
            or replacement in prepared
        ):
            raise CliError("Choose one eligible unconfirmed draft from eval cases.")
        pause = review(
            args,
            "Request a new case without overwriting the unconfirmed upload",
            {
                **_approval(study),
                "case": replacement,
                "maxDrafts": 1,
                "maxRepairs": 1,
                "limits": "Only this case. One draft and up to one repair, with no custom time limit. "
                "Each turn can make several model requests. Proof requires separate review.",
                "cost": "The earlier attempt may have been charged. The replacement may incur new model charges.",
            },
            "replace " + replacement,
        )
        if pause:
            return pause
        return _send(
            client,
            study,
            {"kind": "prepare", "taskSlugs": [replacement], "replaceUnconfirmed": True},
            previous,
        )
    if snapshot.get("pendingUploads"):
        raise CliError(
            "Check the unconfirmed upload with eval cases and eval recover before drafting again."
        )
    if not snapshot["operations"] and (
        snapshot.get("draftDiscovery") != "complete"
        or snapshot.get("savedDraftsUnavailable")
    ):
        raise CliError(
            "Could not rule out earlier drafts. Check eval cases before continuing."
        )
    if snapshot.get("savedDrafts"):
        raise CliError(
            "Found previous uploads. Review eval cases, then use eval recover to reuse them."
        )
    remaining = [n for n in _names(study) if n not in installed and n not in prepared]
    if not remaining:
        return {
            "state": "prepared",
            "cases": len(prepared),
            "next": f"eval cases {sid}",
        }
    names = _selected(remaining, args)
    if len(names) > 25:
        raise CliError(
            "An installation supports up to 25 new cases. Review the benchmark scope."
        )
    previous = _latest(snapshot, "prepare")
    failures = {}
    for op in snapshot["operations"]:
        for failure in op.get("failures", []):
            failures.setdefault(failure["taskSlug"], failure["category"])
    retries = [n for n in names if failures.get(n) == "draft_interrupted"]
    if retries and not args.retry_interrupted:
        raise CliError(
            "A previous draft may have been charged. Inspect eval cases before using --retry-interrupted."
        )
    if any(
        n in failures
        and failures[n]
        not in (
            "generation",
            "draft_interrupted",
            "authorization",
            "rate_limit",
            "draft_invalid",
        )
        for n in names
    ):
        raise CliError(
            "An earlier attempt needs review. Check eval cases and select untouched cases individually."
        )
    continuation = set(snapshot.get("unstartedDrafts", [])) | failures.keys()
    if previous and not continuation.intersection(names):
        previous = None
    if previous and set(names) - continuation:
        raise CliError(
            "Continue the interrupted cases first using --case, then select new cases."
        )
    if any("protected_answer" in row for row in study["claims_matrix"]["rows"]):
        if not all("protected_answer" in row for row in study["claims_matrix"]["rows"]) or retries:
            raise CliError("Verify the original question selection. No drafting was started.")
        pause = review(
            args, "Prepare the reviewed questions without model calls",
            {**_approval(study), "cases": names,
             "proof": "Verify submission format with synthetic controls. During measurement the private grader verifies each answer against the pinned reference."},
            "prepare " + str(len(names)) + " cases",
        )
        if pause:
            return pause
        return _send(client, study, {"kind": "prepare", "taskSlugs": names}, previous)
    batch = {
        "criteriaDigest": study["value_card_digest"],
        "maxDrafts": len(names),
        "maxRepairs": 0 if args.no_repair else len(names),
        "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=minutes)).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        ),
        "continueAfterDisconnect": True,
        "acceptUnknownCost": True,
    }
    if previous:
        batch["resumeVersion"] = previous["version"]
    if retries:
        batch["retryTaskSlugs"] = retries
    pause = review(
        args,
        "Authorize background drafting with unknown model charges",
        {
            **_approval(study),
            "cases": names,
            "alreadySaved": len(prepared),
            "batch": batch,
            "limits": (
                "One draft per case. Repairs are disabled. "
                if args.no_repair
                else "One draft and at most one permitted repair per case. "
            )
            + "A turn can make several model requests. "
            "Work continues after disconnect while authorization lasts. Proof and launch remain separate.",
        },
        "prepare " + str(len(names)) + " cases",
    )
    if pause:
        return pause
    return _send(
        client, study, {"kind": "prepare", "taskSlugs": names, "batch": batch}, previous
    )


def _ordered_reads(read, items):
    """Limit outstanding GETs as well as workers. Stop scheduling on early exit."""
    if len(items) < 2:
        yield from map(read, items)
        return
    with ThreadPoolExecutor(max_workers=_MAX_READS) as pool:
        pending = deque()
        for item in items:
            if len(pending) == _MAX_READS:
                yield pending.popleft().result()
            pending.append(pool.submit(read, item))
        for future in pending:
            yield future.result()


def _review_task(client, snapshot, ref):
    study = snapshot["study"]
    op = next(
        (
            o
            for o in snapshot["operations"]
            if o["command"] == "prepare" and ref in o["tasks"]
        ),
        None,
    )
    _require(op is not None)
    path = (
        path_for(study["study_id"])
        + "/operations/"
        + op["operationId"]
        + "/tasks/"
        + ref["taskSlug"]
    )
    item = client.get(path)
    _require(
        item.get("studyId") == study["study_id"]
        and item.get("expectedRevision") == study["revision_num"]
        and item.get("taskSlug") == ref["taskSlug"]
        and item.get("files")
    )
    return item


def _proof_selection(snapshot, prepared, submitted, args):
    """Keep corrections, the interrupted selection and new work distinct."""
    previous = _latest(snapshot, "prove")
    if previous and previous["status"] not in ("submitted", "failed", "cancelled"):
        raise CliError(_UNCERTAIN)
    pending = [name for name in prepared if name not in submitted]
    # Cancellation can race a Job dispatch. An exact receipt discovered by
    # the server on this read takes precedence over the earlier stop event.
    waiting = set()
    for op in snapshot["operations"]:
        if op["command"] != "prove" or op["status"] not in ("cancelled", "reconcile"):
            continue
        event = op.get("latestEvent", {})
        _require(isinstance(event, dict))
        if event.get("category") != "uncertain":
            continue
        ref = _reference(event)
        name = ref["taskSlug"]
        _require(
            event.get("operationId") == op["operationId"]
            and event.get("version") == op["version"]
            and ref == prepared.get(name)
        )
        if name in pending:
            waiting.add(name)
    if waiting and (
        waiting.intersection(args.only or []) or waiting.issuperset(pending)
    ):
        raise CliError(
            "A proof may already have started. Check eval cases for the missing receipt."
        )
    outstanding = snapshot.get("resumableProofs", [])
    _require(isinstance(outstanding, list))
    resumable = set()
    for raw in outstanding:
        ref = _reference(raw)
        name = ref["taskSlug"]
        _require(
            previous
            and raw == ref == prepared.get(name)
            and name in pending
            and name not in waiting
            and name not in resumable
        )
        resumable.add(name)
    corrected = {
        ref["taskSlug"]
        for op in snapshot["operations"]
        if op["command"] == "prepare" and op.get("corrects")
        for ref in op["tasks"]
        if ref == prepared.get(ref["taskSlug"])
        and ref["taskSlug"] in pending
        and ref["taskSlug"] not in waiting
    }
    eligible = [
        name
        for name in pending
        if name not in waiting
        and (not resumable or name in resumable or name in corrected)
    ]
    if args.only and any(n in pending and n not in eligible for n in args.only):
        raise CliError(
            "Resume the interrupted proof first. Review new cases separately with eval prove --preview."
        )
    # Offer the corrected copies first by default. A user's explicit --case
    # list still selects exactly those eligible packages, with no additions.
    if corrected and not args.only:
        eligible = [name for name in eligible if name in corrected]
    names = _selected(eligible, args)
    # A cancelled request can already have every receipt. Only an open
    # selection needs its ID, including an explicitly reviewed correction
    # while an interrupted selection still has untouched siblings.
    continuing = bool(resumable.intersection(names)) or (
        bool(resumable)
        and previous["status"] in ("failed", "cancelled")
        and corrected.issuperset(names)
    )
    resume = previous if continuing else None
    deferred = [n for n in pending if n not in names and n not in waiting]
    return [prepared[n] for n in names], resume, deferred, sorted(waiting)


def prove(args, client):
    snapshot = client.get(path_for(args.study_id) + "/experience")
    study, prepared, submitted = _receipts(snapshot, args.study_id)
    _idle(snapshot)
    _require(not snapshot.get("refreshTaskNames"))
    # Preparation can predate a conflicting installation. Review the current
    # destination even when all cases already have staging receipts.
    pinned, installed = benchmark(client, args.study_id)
    _require(_approval(pinned) == _approval(study))
    if installed.intersection(prepared):
        raise CliError(
            f"Saved cases overlap the installed benchmark. Check eval install {args.study_id} --step status before verifying."
        )
    missing = set(_names(study)) - installed - set(prepared)
    if missing:
        raise CliError(
            f"Finish preparing {len(missing)} remaining cases before submitting any proof. Use eval prepare."
        )
    tasks, resume, deferred, waiting = _proof_selection(
        snapshot, prepared, submitted, args
    )

    def unobservable(ref):
        return _review_task(client, snapshot, ref).get("unobservable")

    with closing(_ordered_reads(unobservable, tasks)) as checks:
        if any(checks):
            raise CliError(
                "A case has no observable result. Correct the case before proof."
            )
    pause = review(
        args,
        "Verify just these packages in Sandboxes. Compute charges may apply.",
        {
            **_approval(study),
            "cases": tasks,
            **({"awaitingProofReceipts": waiting} if waiting else {}),
            **(
                {
                    "deferredCases": deferred,
                    "nextReview": f"eval prove {args.study_id} --preview",
                }
                if deferred
                else {}
            ),
            "inspection": "Review individual files with eval cases --case ID.",
        },
        "prove " + str(len(tasks)) + " cases",
    )
    if pause:
        return pause
    return _send(client, study, {"kind": "prove", "tasks": tasks}, resume)


def _proof_status(client, proof):
    fields = {name: value for name, value in proof.items() if name != "run"}
    row = client.get("/api/cc/benchmarks/runs/" + str(proof["run"]), params=fields)
    _require(row.get("run") == proof["run"] and row.get("job") == "generate")
    summary = row.get("generateSummary") or {}
    result = {"run": proof["run"], "state": "unconfirmed"}
    if row.get("state") in (
        "RUNNING",
        "PENDING",
        "QUEUED",
        "TERMINATING",
        "BLOCKED",
        "WAITING_FOR_RETRY",
    ):
        return {**result, "state": "running"}
    if (
        row.get("proofIssue")
        or summary.get("genId") != proof["proofId"]
        or summary.get("taskSlug") != proof["taskSlug"]
    ):
        return result
    if (
        row.get("state") == "TERMINATED"
        and row.get("result") == "SUCCESS"
        and not row.get("error")
        and row.get("studioVerified") is True
        and summary.get("proofPassed") is True
        and summary.get("status") == "passed"
        and not summary.get("proofErrors")
    ):
        return {**result, "state": "verified"}
    if (
        row.get("studioCorrectable") is True
        and summary.get("proofPassed") is False
        and summary.get("status") in ("failed_proof", "failed_lint")
        and row.get("state") in ("TERMINATED", "INTERNAL_ERROR")
        and row.get("result") in ("FAILED", "RUN_EXECUTION_ERROR")
    ):
        points = summary.get("proofPoints") or {}
        failed = [
            name
            for name in ("good", "weak", "nop")
            if (points.get(name) or {}).get("status") == "fail"
        ]
        return {**result, "state": "correctable", "failedChecks": failed}
    if (
        row.get("state") in ("TERMINATED", "INTERNAL_ERROR")
        and row.get("result") in ("FAILED", "RUN_EXECUTION_ERROR")
        and summary.get("status") == "rejected_integrity" and summary.get("proofPassed") is False
    ):
        return {**result, "state": "screened"}
    return result


def follow_proofs(client, experience, sid, verified):
    # Keep settled receipts only during one watch, indexed by the entire
    # submission and package. A replacement has a distinct cache key.
    _, prepared, submitted = _receipts(experience, sid)
    progress = {"verified": 0, "submitted": len(submitted)}
    updates = _question_updates(experience, submitted)
    if updates:
        return (
            progress, None,
            f"File screening stopped {len(updates)} cases. Studio mislabeled the public source checksum. "
            f"Use eval prepare {sid} to review corrected copies, then eval prove {sid}.",
        )
    waiting = False
    keys = {name: tuple(sorted(proof.items())) for name, proof in submitted.items()}
    pending = [submitted[name] for name, key in keys.items() if key not in verified]
    with closing(_ordered_reads(partial(_proof_status, client), pending)) as checks:
        for name, key in keys.items():
            if key in verified:
                progress["verified"] += 1
                continue
            outcome = next(checks)
            if outcome["state"] == "running":
                waiting = True
                continue
            if outcome["state"] == "correctable":
                return (
                    progress,
                    None,
                    f"{name} failed verification. Inspect eval cases {sid} --case {name} before using eval correct.",
                )
            if outcome["state"] == "screened":
                return progress, None, f"File screening stopped {name}. Review the original package before continuing."
            if outcome["state"] != "verified":
                return (
                    progress,
                    None,
                    f"Proof for {name} is unconfirmed. Check eval cases before taking action.",
                )
            verified.add(key)
            progress["verified"] += 1
    if waiting:
        return progress, "proof", "Checking submitted packages. No new jobs will start."
    if not submitted or len(submitted) < len(prepared):
        return (
            progress,
            None,
            f"Review remaining packages with eval cases {sid} before starting proof.",
        )
    return progress, None, f"Review the installation with eval install {sid}."


def cases(args, client):
    snapshot = client.get(path_for(args.study_id) + "/experience")
    study, prepared, proofs = _receipts(snapshot, args.study_id)
    result = {**_approval(study), "cases": []}
    names = [name for name in _names(study) if not args.case or name == args.case]
    pending = [proofs[name] for name in names if name in proofs]
    statuses = _ordered_reads(partial(_proof_status, client), pending)
    outcomes = {proof["taskSlug"]: status for proof, status in zip(pending, statuses, strict=True)}
    for name in names:
        row = {"case": name, "saved": name in prepared}
        if name in outcomes:
            row["proof"] = outcomes[name]
        if name in prepared and args.case:
            row["files"] = _review_task(client, snapshot, prepared[name])["files"]
        if name not in prepared:
            failures = [
                f["category"]
                for op in snapshot["operations"]
                for f in op.get("failures", [])
                if f["taskSlug"] == name
            ]
            if failures:
                row["lastFailure"] = failures[0]
        result["cases"].append(row)
    if not result["cases"]:
        raise CliError("That case is not in this revision.")
    for field in (
        "pendingUploads",
        "savedDrafts",
        "draftDiscovery",
        "replaceableDrafts",
    ):
        if snapshot.get(field):
            result[field] = snapshot[field]
    return result


def correct(args, client):
    sid = args.study_id
    snapshot = client.get(path_for(sid) + "/experience")
    study, prepared, proofs = _receipts(snapshot, sid)
    _idle(snapshot)
    proof = proofs.get(args.case)
    if not proof or _proof_status(client, proof)["state"] != "correctable":
        raise CliError(
            "Select one failed, correctable proof. Use eval cases to see the checks."
        )
    files = {
        f["path"]: f["content"]
        for f in _review_task(client, snapshot, prepared[args.case])["files"]
    }
    edits = design_file(args.edits)
    if not edits or any(
        path not in files
        or not (
            path.startswith("environment/base/")
            or path in ("solution/solve.sh", "solution/weak.sh")
        )
        or not isinstance(text, str)
        or text == files[path]
        for path, text in edits.items()
    ):
        raise CliError(
            "Only existing example files and reference or weak answers may be corrected."
        )
    pause = review(
        args,
        "Create a copy with these edits. Original checks stay fixed. Verify it separately.",
        {
            **_approval(study),
            "case": args.case,
            "proofRun": proof["run"],
            "edits": edits,
        },
        "correct " + args.case,
    )
    if pause:
        return pause
    _save_correction(client, study, proof, {"edits": [{"path": k, "content": v} for k, v in edits.items()]})
    return {
        "state": "saved",
        "case": args.case,
        "next": f"eval prove {sid} --case {args.case}",
    }


def _save_correction(client, study, proof, change):
    result = client.post(
        path_for(study["study_id"]) + "/corrections",
        {"revision": study["revision_num"], "proof": proof, **change},
    )
    op = result.get("operation")
    _require(
        _matches(op, study)
        and op.get("corrects") == proof
        and op.get("status") == "ready"
        and op["command"] == "prepare"
        and len(op["tasks"]) == 1
    )
    ref = _reference(op["tasks"][0])
    _require(
        ref["taskSlug"] == proof["taskSlug"]
        and ref["stagingId"] != proof["stagingId"]
        and ref["taskChecksum"] != proof["taskChecksum"]
        and ("proposedChecksum" not in change or ref["taskChecksum"] == change["proposedChecksum"])
    )


def recover(args, client):
    sid = args.study_id
    snapshot = client.get(path_for(sid) + "/experience")
    study, prepared, _ = _receipts(snapshot, sid)
    _idle(snapshot)
    previous = _latest(snapshot, "prepare")
    pending = snapshot.get("pendingUploads", [])
    candidates = pending if previous else snapshot.get("savedDrafts", [])
    if not args.upload:
        return {
            "state": "review",
            "candidates": candidates,
            "next": "Select with --upload CASE=STAGING_ID.",
        }
    refs = []
    for item in args.upload:
        name, sep, staging = item.partition("=")
        if not sep or study_id(name) in prepared or not _UPLOAD.fullmatch(staging):
            raise CliError("Choose an outstanding case and one exact staging ID.")
        source = next(
            (
                c
                for c in candidates
                if c["taskSlug"] == name and c["stagingId"] == staging
            ),
            None,
        )
        _require(source and all(r["taskSlug"] != name for r in refs))
        if previous:
            refs.append(_reference(source))
        else:
            item = client.get(path_for(sid) + f"/saved-tests/{name}/{staging}")
            _require(
                item.get("studyId") == sid
                and item.get("revision") == study["revision_num"]
                and item.get("taskSlug") == name
                and item.get("stagingId") == staging
            )
            if item.get("requiresReview") or item.get("replacement"):
                raise CliError(
                    "This package requires review of a replacement before reuse."
                )
            refs.append(_reference(item))
    _require(not previous or len(refs) == 1)
    pause = review(
        args,
        "Attach existing packages after validation. No new model work.",
        {**_approval(study), "uploads": refs},
        "attach cases",
    )
    if pause:
        return pause
    names = [refs[0]["taskSlug"]] if previous else _names(study)
    return _send(
        client, study, {"kind": "prepare", "taskSlugs": names, "reuse": refs}, previous
    )


def cancel(args, client):
    sid = args.study_id
    snapshot = client.get(path_for(sid) + "/experience")
    study, _, _ = _receipts(snapshot, sid)
    active = [o for o in snapshot["operations"] if o["status"] == "running"]
    if len(active) != 1:
        raise CliError("No single running preparation or proof submission to cancel.")
    op = active[0]
    pause = review(
        args,
        "Stop new dispatches. Submitted runs can continue and incur charges.",
        {**_approval(study), "operation": op["operationId"], "version": op["version"]},
        "stop dispatch",
    )
    if pause:
        return pause
    result = client.post(
        path_for(sid) + "/operations/" + op["operationId"] + "/cancel",
        {"revision": study["revision_num"], "version": op["version"]},
    )
    current = result.get("operation")
    _require(
        _matches(current, study)
        and current["operationId"] == op["operationId"]
        and current.get("status") == "cancelled"
    )
    return {"state": "cancelled", "studyId": sid, "operation": op["operationId"]}
