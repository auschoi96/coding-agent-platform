"""Read-only commands. The service owns evaluation, scoring and publication."""

import re
import sys
import time

from .design import (
    _readers,
    can_retry_reader_check,
    definition_recovery,
    expired_reader_message,
    matched_reader_evidence,
    metastore_blocked,
    paired_study,
    protected_study,
    reader_check_released,
    reader_message,
    reader_setup_message,
    reader_status,
)
from .errors import CliError, safe_text
from .intake import check_text
from .transport import Client, HttpError

_STUDIES = "/api/cc/studies"
_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_SEALED = {"study_locked", "calibrated", "running", "completed"}
_INVALID = "Could not verify the service response. Check the client and app versions."
_CHANGED = "Study identity or revision changed. Reopen the study before continuing."


def register(subparsers) -> None:
    listing = subparsers.add_parser("list", help="List visible studies")
    listing.set_defaults(handler=list_studies, render=render_list)
    for name, help_text, handler, renderer in [
        (
            "status",
            "Check a study's revision, activity and next action",
            status,
            render_status,
        ),
        (
            "watch",
            "Follow existing activity without starting or cancelling work",
            watch,
            render_status,
        ),
        ("results", "Read the verified results export", results, render_results),
    ]:
        command = subparsers.add_parser(name, help=help_text)
        command.add_argument("study_id", type=_study_id)
        command.set_defaults(handler=handler, render=renderer)
        if name == "watch":
            command.add_argument(
                "--timeout",
                type=_timeout,
                default=3600,
                help="Stop after 1–28800 seconds (default 3600)",
            )


def _study_id(value: str) -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise CliError("Use the study ID shown by eval list.", code=2)
    return value


def _timeout(value: str) -> int:
    if not re.fullmatch(r"[0-9]{1,5}", value) or not 1 <= int(value) <= 28800:
        raise CliError("Use a watch timeout between 1 and 28800 seconds.", code=2)
    return int(value)


def _count(value, minimum=0) -> int:
    if type(value) is not int or not minimum <= value < 2**53:
        raise CliError(_INVALID)
    return value


def _items(value) -> list:
    if not isinstance(value, list):
        raise CliError(_INVALID)
    return value


def _record(value) -> dict:
    if not isinstance(value, dict):
        raise CliError(_INVALID)
    return value


def _choice(value, options) -> str:
    if not isinstance(value, str) or value not in options:
        raise CliError(_INVALID)
    return value


def _can_edit(result: dict) -> bool:
    if not isinstance(result.get("canEdit"), bool):
        raise CliError(_INVALID)
    return result["canEdit"]


def _study(row: dict) -> dict:
    if (
        not isinstance(row, dict)
        or not isinstance(row.get("study_id"), str)
        or not _ID.fullmatch(row["study_id"])
    ):
        raise CliError(_INVALID)
    # Keep private conversation IDs, examples, answers and editable design out of the listing.
    return {
        "studyId": row["study_id"],
        "revision": _count(row.get("revision_num"), 1),
        "status": _choice(
            row.get("status"), _SEALED | {"draft", "card_locked", "archived"}
        ),
        "currentStep": _count(row["current_step"], 1)
        if "current_step" in row
        else None,
    }


def list_studies(args, client: Client) -> dict:
    result = client.get(_STUDIES)
    studies = [_study(row) for row in _items(result.get("studies"))]
    if len({study["studyId"] for study in studies}) != len(studies):
        raise CliError(_INVALID)
    return {
        "canEdit": _can_edit(result),
        "studies": sorted(studies, key=lambda s: s["studyId"]),
    }


def render_list(result: dict) -> str:
    return (
        "\n".join(
            f"{row['studyId']}  revision {row['revision']}  {row['status']}"
            for row in result["studies"]
        )
        or "No studies visible to this profile."
    )


def doctor(args, client: Client) -> dict:
    listing = list_studies(args, client)
    return {
        "workspaceId": client.workspace_id,
        "workspaceUrl": client.workspace_url,
        "app": client.app,
        "user": client.user,
        "version": 1,
        "buildId": client.build_id,
        "features": list(client.features),
        "canEdit": listing["canEdit"],
        "visibleStudies": len(listing["studies"]),
    }


def render_doctor(result: dict) -> str:
    access = "edit access" if result["canEdit"] else "read access"
    return (
        f"Verified {result['user']} in workspace {result['workspaceId']} ({result['workspaceUrl']})\n"
        f"{result['app']}  protocol {result['version']}  build {result['buildId']}\n"
        f"{result['visibleStudies']} visible studies · {access}"
    )


def _export(client: Client, study_id: str) -> dict:
    envelope = client.get(f"{_STUDIES}/{_study_id(study_id)}/results")
    if _count(envelope.get("version")) != 1 or envelope.get("studyId") != study_id:
        raise CliError(_INVALID)
    revision = _count(envelope.get("revision"), 1)
    state = _choice(
        envelope.get("state"), {"ready", "pending", "withheld", "unavailable"}
    )
    summary = envelope.get("summary")
    if not isinstance(summary, str):
        raise CliError(_INVALID)
    export = None
    if state == "ready":
        export = envelope.get("results")
        if (
            not isinstance(export, dict)
            or _count(export.get("version", 1)) != 1
            or _count(export.get("revision", revision)) != revision
        ):
            raise CliError(_INVALID)
    return {
        "version": 1,
        "studyId": study_id,
        "revision": revision,
        "state": state,
        "summary": safe_text(summary),
        "results": export,
    }


def results(args, client: Client) -> dict:
    envelope = _export(client, args.study_id)
    if args.format == "json" and envelope["state"] == "ready":
        export = envelope["results"]
        if "businessOutcome" in export:
            _check_business_report(export["businessOutcome"])
        return export
    return envelope


def _check_business_report(report) -> None:
    """Only aggregate evidence belongs in this part of the public JSON export."""
    fields = {
        "measure", "unit", "primaryCases", "otherCases", "targetPercent", "current",
        "candidate", "deltaPoints", "higher", "lower", "tied",
    }
    if set(_record(report)) != fields:
        raise CliError(_INVALID)
    for key, limit in (("measure", 240), ("unit", 100)):
        label = report[key]
        check_text(label)
        if len(label) > limit or not label.isprintable() or safe_text(label) != label.strip():
            raise CliError(_INVALID)
    primary = _count(report["primaryCases"], 1)
    _count(report["otherCases"])
    target = report["targetPercent"]
    if target is not None and (type(target) not in (int, float) or not 0 <= target <= 100):
        raise CliError(_INVALID)
    for key in ("current", "candidate"):
        setup = report[key]
        if key == "candidate" and setup is None:
            continue
        if set(_record(setup)) != {"accepted", "attempts", "rate", "meetsTarget", "modelCostPerAcceptanceUsd"}:
            raise CliError(_INVALID)
        rate, met, cost = setup["rate"], setup["meetsTarget"], setup["modelCostPerAcceptanceUsd"]
        if (
            _count(setup["accepted"]) > _count(setup["attempts"], primary)
            or type(rate) not in (int, float) or not 0 <= rate <= 1
            or (met is not None and (target is None or type(met) is not bool))
            or (cost is not None and (type(cost) not in (int, float) or not 0 <= cost < float("inf")))
        ):
            raise CliError(_INVALID)
    delta = report["deltaPoints"]
    if delta is not None and (report["candidate"] is None or type(delta) not in (int, float) or not -100 <= delta <= 100):
        raise CliError(_INVALID)
    for key in ("higher", "lower", "tied"):
        if report[key] is not None and (report["candidate"] is None or _count(report[key]) > primary):
            raise CliError(_INVALID)


def render_results(result: dict) -> str:
    hint = {
        "ready": "Use --format json for the full export.",
        "pending": "Check again after publication.",
        "withheld": "Review the evidence in Studio before interpreting scores.",
        "unavailable": "Check study status and access.",
    }[result["state"]]
    lines = [f"{result['studyId']} · revision {result['revision']} · results {result['state']}"]
    export = result["results"] if result["state"] == "ready" else None
    if export and "businessOutcome" in export:
        _check_business_report(export["businessOutcome"])
        lines.extend(_business_lines(export["businessOutcome"]))
    lines.append(result["summary"])
    if export:
        lines.extend(_metric_lines(export))
    return "\n".join([*lines, hint])


def _business_lines(report):
    """Display the shared report, without deriving a rate or target from run metrics."""
    yield f"Acceptance measure · {report['measure']} · Unit · {report['unit']}"
    yield f"  Primary cases · {report['primaryCases']} · Other cases excluded · {report['otherCases']}"
    yield "  Each primary case has equal weight. Accepted attempts pass all required checks."
    if report["targetPercent"] is not None:
        yield f"  Acceptance target · {report['targetPercent']}% · For review only. No automatic promotion."
    for key in ("current", "candidate"):
        setup = report[key]
        if setup is None:
            continue
        line = f"  {key.title()} · {setup['rate']:.1%} · {setup['accepted']}/{setup['attempts']} attempts accepted"
        if report["targetPercent"] is not None:
            status = {True: "target met", False: "below target", None: "target status unavailable"}
            line += " · " + status[setup["meetsTarget"]]
        yield line
        cost = setup["modelCostPerAcceptanceUsd"]
        amount = "unknown" if cost is None else f"USD {cost:.4g}"
        yield f"    Recorded model cost per acceptance · {amount}"
    if report["deltaPoints"] is not None:
        yield f"  Acceptance change · {report['deltaPoints']:+.1f} percentage points"
    if report["candidate"] is not None:
        counts = [f"{report[key]} {key}" for key in ("higher", "lower", "tied") if report[key] is not None]
        if counts:
            yield "  Primary cases · " + " · ".join(counts)


def _metric_lines(export):
    """Display the published aggregates. Never combine attempts or fill missing values."""

    def number(value):
        return f"{value:.5g}" if type(value) in (float, int) else "unknown"

    for run in export.get("runs", []):
        key = safe_text(str(run["runId"]))
        verdict = safe_text(run.get("verdict") or "awaiting a verdict")
        cost = run.get("costUsd")
        amount = f"USD {cost:.4f}" if type(cost) in (int, float) else "cost unknown"
        yield f"{key} · {verdict} · {amount}"
        if run.get("originalReference"):
            yield "  Original measurement"
        if run.get("evidence"):
            for metric in run.get("referenceMetrics") or []:
                coverage = f"{number(metric.get('observed'))}/{number(metric.get('eligible'))} observed"
                yield f"  {safe_text(metric['name'])} · {number(metric.get('mean'))} · {coverage}"
        pair = run.get("pair")
        if pair:
            yield f"  {safe_text(pair['referenceRun'])} → {safe_text(pair['candidateRun'])}"
        metrics = (
            pair.get("metrics")
            if pair
            else run.get("comparisonMetrics")
            if run.get("evidence")
            else []
        )
        for metric in metrics or []:
            interval = "interval unavailable"
            if metric.get("low") is not None and metric.get("high") is not None:
                interval = (
                    f"interval [{number(metric['low'])}, {number(metric['high'])}]"
                )
            yield (
                f"  {safe_text(metric['name'])} · {number(metric.get('baselineMean'))} → "
                f"{number(metric.get('candidateMean'))} · change {number(metric.get('delta'))} · "
                f"{interval} · {number(metric.get('tasks'))} matched cases"
            )


def _optional(client: Client, path: str) -> dict | None:
    # Owners can read the journal. Launch receipts require approver access.
    # Never turn a denied or temporarily unavailable lookup into an empty list.
    try:
        return client.get(path)
    except HttpError as error:
        if error.status in (403, 503):
            return None
        raise


def _same_revision(activity: dict, study: dict) -> None:
    if (
        not isinstance(activity, dict)
        or activity.get("studyId") != study["studyId"]
        or _count(activity.get("revision"), 1) != study["revision"]
    ):
        raise CliError(_CHANGED)


def _operation(operation: dict, study: dict) -> dict:
    _same_revision(operation, study)
    key = operation.get("operationId")
    if not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{64}", key):
        raise CliError(_INVALID)
    return {
        "operationId": key,
        "command": _choice(operation.get("command"), {"prepare", "prove"}),
        "status": _choice(
            operation.get("status"),
            {
                "running",
                "paused",
                "ready",
                "submitted",
                "failed",
                "cancelled",
                "reconcile",
            },
        ),
        "taskReferences": len(_items(operation.get("tasks"))),
        "failures": len(_items(operation.get("failures", []))),
        "remaining": len(_items(operation["remainingTaskSlugs"]))
        if "remainingTaskSlugs" in operation
        else None,
    }


def _setup(row: dict, attempts: int) -> dict:
    name = _record(row).get("name")
    if not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,39}", name):
        raise CliError(_INVALID)
    rounds = _items(row.get("rounds", []))
    if len(rounds) > attempts:
        raise CliError(_INVALID)
    reported = 0
    issues = []
    for number, item in enumerate(rounds, 1):
        state = _choice(
            _record(item).get("state"), {"reported", "retried", "retrying", "error"}
        )
        if state in ("reported", "retried"):
            reported += 1
        if state != "reported":
            excluded = _count(item["excluded"], 1) if "excluded" in item else None
            remaining = _count(item["remaining"], 1) if "remaining" in item else None
            if remaining and (not excluded or remaining > excluded):
                raise CliError(_INVALID)
            issues.append(
                {
                    "round": number,
                    "state": state,
                    "excluded": excluded,
                    "remaining": remaining,
                }
            )
    return {
        "name": name,
        "reportedRounds": reported if rounds else None,
        "issues": issues,
    }


_ENVIRONMENT_ISSUES = {
    "binding": "Check the installed Job and the locked study revision.",
    "identity": "Use setup --study to check the trial identity and its workspace access.",
    "mcp": "Verify the trial identity can discover tools on the selected MCP services.",
    "control_package": "Verify the control Sandbox starts without the package under test.",
    "image_package": "Check the pinned image, registry access and exact package version.",
    "cleanup": "Have an admin confirm Sandbox cleanup before continuing.",
}


def _launch(row: dict) -> dict:
    if not isinstance(row, dict):
        raise CliError(_INVALID)
    kind = _choice(row.get("kind"), {"known_answer", "calibration", "measurement"})
    state = _choice(
        row.get("status"),
        {"pending", "running", "succeeded", "failed", "partial", "unknown"},
    )
    run = row.get("runId")
    if run is None:
        if state not in {"pending", "partial", "unknown"}:
            raise CliError(_INVALID)
    elif not isinstance(run, str) or not re.fullmatch(r"[1-9][0-9]{0,17}", run):
        raise CliError(_INVALID)
    result = {"kind": kind, "status": state, "runId": run}
    if "environmentIssue" in row:
        if kind != "known_answer" or state != "failed":
            raise CliError(_INVALID)
        result["environmentIssue"] = _choice(row["environmentIssue"], set(_ENVIRONMENT_ISSUES))
    if "access" in row:
        access = _record(row["access"])
        result["access"] = {
            "scope": _choice(access.get("scope"), {"domain", "tools"}),
            "state": _choice(
                access.get("state"),
                {
                    "started",
                    "verified",
                    "tools_unavailable",
                    "domain_not_visible",
                    "ambiguous_domain",
                    "unavailable",
                },
            ),
        }
    if kind == "known_answer" and state == "succeeded" and row.get("grader"):
        grader = _record(row["grader"])
        result["grader"] = {
            "state": _choice(
                grader.get("state"),
                {
                    "eligible",
                    "reference_failed",
                    "empty_passed",
                    "insufficient_controls",
                    "false_passes",
                    "unverified",
                },
            ),
            "tested": _count(grader["tested"]),
            "falsePasses": _count(grader["falsePasses"]),
        }
    if kind == "measurement" and state == "failed" and row.get("stopped"):
        result["reason"] = _choice(
            _record(row["stopped"]).get("reason"),
            {"cancelled", "timeout", "skipped", "failed", "lookup_unverified"},
        )
    if state != "running":
        return result
    if kind == "known_answer" and "progress" in row:
        progress = _record(row["progress"])
        completed, total = (
            _count(progress.get("completed")),
            _count(progress.get("total"), 1),
        )
        if completed > total:
            raise CliError(_INVALID)
        result["progress"] = {"completed": completed, "total": total}
    if kind in {"calibration", "measurement"} and kind in row:
        details = _record(row[kind])
        result["phase"] = _choice(
            details.get("phase"),
            {"queued", "preflight", "running", "scoring", "finishing"},
        )
        result["attempts"] = _count(details.get("attempts"), 1)
        if kind == "calibration" and "roundsDone" in details:
            result["roundsDone"] = _count(details["roundsDone"])
            if result["roundsDone"] > result["attempts"]:
                raise CliError(_INVALID)
        if kind == "measurement":
            result["setups"] = [
                _setup(s, result["attempts"]) for s in _items(details.get("setups"))
            ]
            names = [setup["name"] for setup in result["setups"]]
            if not names or names[0] != "current" or len(names) != len(set(names)):
                raise CliError(_INVALID)
    return result


def _history(data: dict, study: dict, original: dict) -> list:
    _same_revision(data, study)
    for key, source in [
        ("studyLockDigest", "study_lock_digest"),
        ("valueCardDigest", "value_card_digest"),
    ]:
        digest = data.get(key)
        if (
            not isinstance(digest, str)
            or not re.fullmatch(r"[0-9a-f]{64}", digest)
            or digest != original.get(source)
        ):
            raise CliError(_CHANGED)
    launches = []
    expected = (original.get("claims_matrix") or {}).get("sealed_suite_digest")
    for raw in _items(data.get("launches")):
        row = _launch(raw)
        if (
            expected
            and "grader" in row
            and raw["grader"].get("suiteDigest") != expected
        ):
            row["grader"]["state"] = "different_benchmark"
        launches.append(row)
    if len({row["kind"] for row in launches}) != len(launches):
        raise CliError(_INVALID)
    return launches


def _measurement_arrived(export: dict, study: dict, run: str) -> bool:
    # Match the web client's hasMeasurementRows. Seeing current alone cannot
    # finish a watch for a comparison. This checks publication only.
    current = f"job-{run}"
    expected = {current}
    plan = _record(study.get("arms_plan") or {})
    for arm in _items(plan.get("arms", [])):
        name = _record(arm).get("name")
        if not isinstance(name, str) or not name:
            raise CliError(_INVALID)
        if name != "current":
            expected.add(f"{current}-{name}")
    rows = []
    for row in _items(export.get("runs", [])):
        run_id = _record(row).get("runId")
        if not isinstance(run_id, str):
            raise CliError(_INVALID)
        if row.get("currentRunId") == current or (
            "currentRunId" not in row and run_id in expected
        ):
            rows.append(run_id)
    return len(rows) == len(expected) and set(rows) == expected


def status(args, client: Client, *, verified: set | None = None) -> dict:
    path = f"{_STUDIES}/{_study_id(args.study_id)}"
    detail = client.get(path)
    raw = detail.get("study")
    study = _study(raw)
    if study["studyId"] != args.study_id:
        raise CliError(_CHANGED)
    can_edit = _can_edit(detail)
    sealed = study["status"] in _SEALED
    owner = raw.get("owner_user")
    experience = None
    if can_edit and isinstance(owner, str) and owner.lower() == client.user:
        experience = _optional(client, path + "/experience")
    operations = pending = discovery = None
    if experience is not None:
        if (
            _study(experience.get("study")) != study
            or experience["study"].get("owner_user") != owner
        ):
            raise CliError(_CHANGED)
        operations = [
            _operation(op, study) for op in _items(experience.get("operations"))
        ]
        pending = [_count(run, 1) for run in _items(experience.get("pendingRuns"))]
        if "draftDiscovery" in experience:
            discovery = _choice(
                experience["draftDiscovery"], {"complete", "partial", "unavailable"}
            )
    history = (
        _optional(client, path + "/launch-history") if sealed and can_edit else None
    )
    launches = _history(history, study, raw) if history is not None else None
    publication = None
    if sealed:
        export = _export(client, args.study_id)
        _same_revision(export, study)
        publication = {"state": export["state"], "summary": export["summary"]}
        measurement = next(
            (row for row in launches or [] if row["kind"] == "measurement"), None
        )
        if (
            measurement
            and measurement["status"] == "succeeded"
            and export["state"] == "ready"
        ):
            publication["latestMeasurementIncluded"] = _measurement_arrived(
                export["results"], raw, measurement["runId"]
            )
    snapshot = {
        **study,
        **({"measurementMode": "pilot"} if (raw.get("claims_matrix") or {}).get("measurement_mode") == "pilot" else {}),
        "canEdit": can_edit,
        "operations": operations,
        "pendingRuns": pending,
        "draftDiscovery": discovery,
        "launches": launches,
        "results": publication,
    }
    if can_edit and (paired_study(raw) or sealed and protected_study(raw)):
        # A denied or stale access review must not hide an earlier readout or
        # let a successful grader report alone authorize a paid first readout.
        snapshot["readers"] = {"state": "unavailable"}
        if isinstance(owner, str) and owner.lower() == client.user:
            try:
                access = reader_status(_readers(client, raw), raw)
                snapshot["readers"] = matched_reader_evidence(access, launches) if sealed else access
            except CliError:
                pass
    snapshot["waitingFor"], snapshot["nextAction"] = _next(snapshot, raw)
    if (
        experience and study["status"] == "card_locked" and operations
        and not metastore_blocked(snapshot.get("readers", {}))
        and not snapshot["waitingFor"]
        and (experience.get("questionUpdates") or (
            operations[0]["status"] == "ready" and operations[0]["command"] == "prepare"
            and experience["operations"][0].get("corrects")
        ))
    ):
        from .operations import _question_updates, _receipts

        _, _, submitted = _receipts(experience, args.study_id)
        snapshot["nextAction"] = (
            f"Some question files still need an update. Review eval prepare {args.study_id}."
            if _question_updates(experience, submitted)
            else f"Corrected copies need fresh verification. Review eval prove {args.study_id}."
        )
    if (
        verified is not None
        and experience
        and study["status"] == "card_locked"
        and operations
        and operations[0]["command"] == "prove"
        and operations[0]["status"] == "submitted"
    ):
        from .operations import follow_proofs

        progress, wait, next_action = follow_proofs(
            client, experience, args.study_id, verified
        )
        snapshot.update(proofs=progress, waitingFor=wait, nextAction=next_action)
    return snapshot


def _reader_next(snapshot, launches, study):
    sid = snapshot["studyId"]
    access = snapshot["readers"]
    state = access["state"]
    check = access.get("preflight") or {}
    if state == "attention" or check.get("state") == "attention" or "cleanup" in (access.get("issue"), check.get("issue")):
        return None, "Cleanup is unverified. Ask an administrator to check temporary access before any further launch."
    if state == "cleaning" or check.get("state") == "cleaning":
        return "cleanup", f"Wait for confirmed cleanup with eval watch {sid}. Keep measurement on hold."
    if state in {"preparing", "checking", "running"}:
        return "activity", f"Follow the active reader comparison with eval watch {sid}."
    if (state == "unavailable" and access.get("issue") == "model"
            and (snapshot.get("results") or {}).get("state") not in ("ready", "withheld")):
        return None, reader_setup_message(sid)
    if metastore_blocked(access):
        # A current discovery cannot invalidate a published readout or
        # replace the progress of work already in flight.
        if ((snapshot.get("results") or {}).get("state") in ("ready", "withheld")
                or any(r["status"] in ("pending", "running") for r in launches + (snapshot["operations"] or []))):
            return None
        return None, reader_message(access)
    if state == "blocked":
        if (snapshot.get("results") or {}).get("state") == "pending" and any(
            row["kind"] == "measurement" and row["status"] == "failed" for row in launches
        ) and (recovery := definition_recovery(study, access)):
            return None, recovery
        return None, f"Reader setup blocked the measurement. Review eval access {sid} with an admin before a new study."
    if not snapshot.get("results") and state == "missing" and not snapshot["operations"] and not snapshot["pendingRuns"]:
        if access.get("protectedGrading"):
            setup = "" if access.get("modelPolicy") == "enabled" else " " + reader_setup_message(sid)
            return None, f"Review the private request with eval access {sid} --prepare-readers." + setup
        return None, "No pair is registered. Use /readers in terminal Studio for a private request."
    if not snapshot.get("results") or snapshot.get("measurementMode") != "pilot":
        return None  # Ordinary comparisons keep their existing design and consistency steps.
    if any(row["kind"] == "measurement" for row in launches) or snapshot["results"]["state"] != "pending":
        return None
    if snapshot["launches"] is None or any(row["status"] in {"pending", "running", "partial", "unknown"} for row in launches):
        return None
    known = next((row for row in launches if row["kind"] == "known_answer"), None)
    if (known and known["status"] == "failed" and known.get("runId") == check.get("run")
            and check.get("state") in {"preparing", "checking", "running"}):
        return "cleanup", f"The check stopped. Wait for temporary access cleanup with eval watch {sid}."
    if state == "expired" and access.get("restrictedSandbox"):
        return None, expired_reader_message(sid)
    if (known and known["status"] in {"failed", "succeeded"}
            and (not check or (check.get("run") != known.get("runId") and check.get("state") in {"released", "blocked"}))
            and state in {"available", "approved"} and not access.get("issue")):
        return None, (
            f"The latest check ended without a matching access record. Refresh eval access {sid}. "
            "If it stays missing, have an admin confirm that no temporary access remains. "
            f"Then review eval reuse {sid} --as NEW_ID and register the readers again. "
            "The installed benchmark stays available. Measurement is on hold."
        )
    if state == "available":
        return None, f"Review temporary reader and grader access with eval access {sid} --approve."
    if state != "approved" or access.get("issue"):
        return None, f"Check the locked study’s reader approval with eval access {sid}. Measurement is on hold."
    if not launches and not check:
        return None, f"Review the model-free access and grader check with eval known-answer {sid} --preview."
    if len(launches) == 1 and known:
        if can_retry_reader_check(access, known):
            if recovery := definition_recovery(study, access):
                return None, recovery
            return None, (
                "The known-answer run failed and cleanup is confirmed. Resolve the issue, then review and "
                f"confirm a new eval known-answer {sid} on this locked study. No measurement was launched."
            )
        if known["status"] == "succeeded" and reader_check_released(access, known["runId"]):
            return None
    return None, f"Verify the reader check and cleanup for the exact known-answer run with eval access {sid}. Measurement is on hold."


def _next(snapshot: dict, study: dict) -> tuple[str | None, str]:
    sid = snapshot["studyId"]
    operations = snapshot["operations"] or []
    launches = snapshot["launches"] or []
    if snapshot.get("readers"):
        action = _reader_next(snapshot, launches, study)
        if action:
            return action
    if any(row["status"] == "running" for row in operations + launches):
        return (
            "activity",
            "Check progress with eval watch. Stopping the watch leaves work running.",
        )
    if snapshot.get("measurementMode") == "pilot" and any(
        row["kind"] == "measurement" and row["status"] == "failed" for row in launches
    ) and (snapshot.get("results") or {}).get("state") == "pending":
        return None, (
            "The first readout failed before scores were published. Review the stopped measurement and any "
            f"temporary access cleanup. After resolving the cause, use eval reuse {sid} --as NEW_ID for a fresh study."
        )
    if len(launches) == 1 and launches[0].get("environmentIssue"):
        return None, (
            _ENVIRONMENT_ISSUES[launches[0]["environmentIssue"]]
            + f" After resolving the issue, review eval reuse {sid} --as NEW_ID. Measurement is on hold."
        )
    if any(row["status"] in {"partial", "unknown", "failed"} for row in launches):
        return (
            None,
            "Check the recorded launch in Studio before considering another run.",
        )
    if any(row["status"] == "pending" for row in launches):
        return (
            "dispatch",
            "Wait for a verified dispatch receipt. Avoid a duplicate launch.",
        )
    if any(
        row.get("grader", {}).get("state") == "different_benchmark" for row in launches
    ):
        return (
            None,
            "The known-answer report does not match the sealed cases. Reuse the setup and verify the current benchmark.",
        )
    if any(
        row.get("grader", {}).get("state") == "insufficient_controls"
        for row in launches
    ):
        return (
            None,
            "Too few scored controls. With zero false passes, 13 negative controls are needed before paid consistency.",
        )
    if any(
        row.get("grader", {}).get("state") not in (None, "eligible") for row in launches
    ):
        return None, "Review the known-answer check before paid consistency."
    if operations and operations[0]["status"] in {
        "paused",
        "reconcile",
        "cancelled",
        "failed",
    }:
        return (
            None,
            f"Review saved work with eval cases {sid}. Check eval recover {sid} for interrupted uploads.",
        )
    publication = snapshot["results"]
    if publication:
        if publication["state"] == "withheld":
            if "integrity review is pending" in (publication.get("summary") or "").lower():
                return None, "Open this measurement in Evals to review flagged attempts. Keep the current run while review is pending."
            return (
                None,
                "Resolve the evidence review in Studio before interpreting scores.",
            )
        if publication.get("latestMeasurementIncluded") is False:
            return (
                "publication",
                "The export does not yet cover every setup in the latest measurement.",
            )
        if publication["state"] == "ready":
            return None, f"Inspect the published runs with eval results {sid}."
        if any(
            row["kind"] == "measurement" and row["status"] == "succeeded"
            for row in launches
        ):
            if publication["state"] == "pending":
                return (
                    "publication",
                    "Execution finished. Wait for verified results to publish.",
                )
            return (
                None,
                "Execution finished. Check access and result availability in Studio.",
            )
        if snapshot["launches"] is None:
            return (
                None,
                "Check access to recent activity before considering a new launch.",
            )
        if snapshot["canEdit"] and publication["state"] == "pending":
            if any(row["kind"] == "calibration" for row in launches):
                return (
                    None,
                    f"Check the matching calibration receipt with eval run {sid} --preview.",
                )
            known = next(
                (row for row in launches if row["kind"] == "known_answer"), None
            )
            if not known:
                return (
                    None,
                    f"Review the locked benchmark with eval known-answer {sid} --preview.",
                )
            if known.get("grader", {}).get("state") != "eligible":
                return (
                    None,
                    "The grader report is missing. Check again before starting paid consistency."
                    if snapshot.get("measurementMode") != "pilot" else "Verify the grader report before the first readout.",
                )
            if snapshot.get("measurementMode") == "pilot":
                return None, f"Review the descriptive measurement with eval run {sid} --preview. No consistency run is required."
            return (
                None,
                f"Review consistency costs with eval calibrate {sid} --preview.",
            )
    if snapshot["pendingRuns"]:
        return (
            None,
            "Check the proof receipts with eval watch. A submission alone cannot verify a proof.",
        )
    if snapshot["draftDiscovery"] in {"partial", "unavailable"}:
        return None, "Check saved drafts in Studio before starting any new preparation."
    return None, {
        "draft": "Review the saved design with eval design or continue with studio resume.",
        "card_locked": "Check eval cases. Use eval prepare for missing cases or eval seal for an installed suite.",
        "study_locked": "Review the locked study and required checks in Studio.",
        "calibrated": "Review calibration evidence and measurement readiness in Studio.",
        "running": "Check recent activity in Studio before starting any new work.",
        "completed": "Check published results and access in Studio.",
        "archived": "Review the archived study in Studio.",
    }[snapshot["status"]]


def _render_launch(row: dict) -> list[str]:
    run = f" run {row['runId']}" if row["runId"] else ""
    line = f"{row['kind'].replace('_', ' ')}{run} · {row['status']}"
    if "reason" in row:
        line += f" ({row['reason']})"
    if "phase" in row:
        line += f" · {row['phase']}"
    if "progress" in row:
        progress = row["progress"]
        line += f" · {progress['completed']} of {progress['total']} checks executed"
    if "roundsDone" in row:
        line += f" · {row['roundsDone']} of {row['attempts']} rounds reported"
    lines = [line]
    if "access" in row:
        lines.append(
            f"  Trial access · {row['access']['scope']} · {row['access']['state']}"
        )
    if "grader" in row:
        g = row["grader"]
        lines.append(
            f"  Grader · {g['state']} · {g['falsePasses']} false passes in {g['tested']} negative controls"
        )
    for setup in row.get("setups", []):
        reported = setup["reportedRounds"]
        counts = (
            "awaiting round reports"
            if reported is None
            else f"{reported} of {row['attempts']} rounds reported"
        )
        lines.append(f"  {setup['name']} · {counts}")
        for issue in setup["issues"]:
            detail = f"    round {issue['round']} · {issue['state']}"
            if issue["excluded"] is not None:
                remaining = (
                    issue["remaining"] if issue["remaining"] is not None else "unknown"
                )
                detail += f" · {issue['excluded']} initially excluded · still excluded {remaining}"
            lines.append(detail)
    return lines


def render_status(result: dict) -> str:
    lines = [
        f"{result['studyId']} · revision {result['revision']} · {result['status']}"
    ]
    if result["currentStep"] is not None:
        lines[0] += f" · saved step {result['currentStep']}"
    if result["operations"] is None:
        lines.append("Owner activity unavailable.")
    elif result["operations"]:
        op = result["operations"][
            0
        ]  # Latest first. Journal references alone never prove a result.
        lines.append(
            f"{op['command']} {op['operationId']} · {op['status']} · {op['taskReferences']} task references"
        )
        if op["remaining"] is not None:
            lines.append(f"{op['remaining']} cases remaining in this request")
        if op["failures"]:
            lines.append(f"{op['failures']} failures recorded in this operation")
    if result.get("proofs"):
        proof = result["proofs"]
        lines.append(
            f"{proof['verified']} of {proof['submitted']} submitted packages verified"
        )
    elif result["pendingRuns"]:
        lines.append(
            "Proof run references · " + ", ".join(map(str, result["pendingRuns"]))
        )
    if result["draftDiscovery"] in ("partial", "unavailable"):
        lines.append("Saved draft lookup " + result["draftDiscovery"])
    if result["status"] in _SEALED and result["launches"] is None:
        lines.append("Launch history unavailable.")
    for row in result["launches"] or []:
        lines.extend(_render_launch(row))
    if readers := result.get("readers"):
        lines.append(f"Reader access · {readers['state']}")
        if (message := reader_message(readers)) and message != result["nextAction"]:
            lines.append(message)
    if result["results"]:
        lines.append(
            f"Study results {result['results']['state']} · {result['results']['summary']}"
        )
    lines.append(result["nextAction"])
    return "\n".join(lines)


def _check_watch(previous: dict, current: dict) -> None:
    _same_revision(current, previous)
    for op in previous["operations"] or []:
        if op["status"] == "running" and not any(
            row["operationId"] == op["operationId"]
            for row in current["operations"] or []
        ):
            raise CliError(
                "Could not verify the watched operation. Check saved activity in Studio."
            )
    latest = {row["kind"]: row for row in current["launches"] or []}
    for launch in previous["launches"] or []:
        if (
            launch["status"] not in {"running", "pending"}
            and previous["waitingFor"] != "publication"
        ):
            continue
        row = latest.get(launch["kind"])
        if row is None or (launch["runId"] and row["runId"] != launch["runId"]):
            raise CliError(
                "The watched launch changed or became unavailable. Check history before continuing."
            )


def watch(args, client: Client) -> dict:
    deadline = time.monotonic() + args.timeout
    delay = 2
    previous = None
    verified = set()
    reads = 0
    while True:
        current = status(args, client, verified=verified)
        if previous:
            _check_watch(previous, current)
        waiting = current["waitingFor"]
        if not waiting:
            return current
        reads = reads + 1 if previous and waiting == previous["waitingFor"] else 1
        if waiting in {"dispatch", "publication"} and reads >= (
            6 if waiting == "dispatch" else 12
        ):
            break
        if current != previous:
            print(render_status(current), file=sys.stderr, flush=True)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(delay, remaining))
        if time.monotonic() >= deadline:
            break
        delay = min(30, delay * 2)
        previous = current
    return {
        **current,
        "watchStopped": True,
        "nextAction": "Automatic checks stopped. Reopen status before continuing. No cancellation was requested.",
    }
