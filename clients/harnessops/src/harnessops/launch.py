"""One reviewed, study-bound launch per invocation. Only the app broker can dispatch."""

import math
import re

from .design import (
    READER_POLICY_FIELDS,
    READER_CHECK_NOTICE,
    READER_NOTICES,
    RESTRICTED_MODES,
    SYNTHETIC_ATTESTATION,
    SYNTHETIC_NAMES_NOTICE,
    _readers,
    can_retry_reader_check,
    expired_reader_message,
    matched_reader_evidence,
    metastore_blocked,
    metastore_message,
    paired_study,
    protected_study,
    reader_check_released,
    reader_flags,
    reader_message,
    reader_mode,
    reader_status,
)
from .errors import CliError
from .review import checked_study, review, render_decision, study_id, text_field

_ACTIONS = {
    "known-answer": "known_answer",
    "calibrate": "calibration",
    "run": "measurement",
}
_INVALID = "Launch details do not match this study. Check status and review the sealed plan again."
_UNCERTAIN = "Submission outcome is uncertain. Check eval status and launch history before continuing."
_HEX = re.compile(r"[a-f0-9]{64}")
_CHECKS = ("known_answer", "calibration", "measurement")
_READER_MARKERS = {
    "allowSyntheticNames": "synthetic_names=true", "restrictedSandbox": "restricted_sandbox=true",
    "controlledQuery": "controlled_query=true",
}
_READER_NOTICES = {**READER_NOTICES, "allowSyntheticNames": SYNTHETIC_NAMES_NOTICE}


def register(subparsers):
    for name, kind in _ACTIONS.items():
        parser = subparsers.add_parser(
            name, help=f"Review and confirm {kind.replace('_', ' ')} separately"
        )
        parser.add_argument("study_id", type=study_id)
        parser.add_argument(
            "--preview", action="store_true", help="Review without launching"
        )
        if kind == "calibration":
            parser.add_argument(
                "--workers", type=int, choices=range(1, 5), help="Workers per setup"
            )
        parser.set_defaults(handler=launch, render=render_decision, kind=kind)


def _require(condition):
    if not condition:
        raise CliError(_INVALID)


def _identity(study):
    return {
        "study_id": study["study_id"],
        "study_revision": study["revision_num"],
        "value_card_digest": study["value_card_digest"],
        "study_lock_digest": study["study_lock_digest"],
    }


def _history(client, root, study):
    history = client.get(root + "/launch-history")
    _require(
        history.get("studyId") == study["study_id"]
        and history.get("revision") == study["revision_num"]
        and history.get("studyLockDigest") == study["study_lock_digest"]
        and history.get("valueCardDigest") == study["value_card_digest"]
    )
    prior = history.get("launches")
    _require(isinstance(prior, list))
    return prior


def _check_history(client, root, study, preview, suite_digest=None):
    kind = preview["kind"]
    protected = protected_study(study)
    access = reader_status(_readers(client, study), study) if protected or paired_study(study) else {}
    if access.get("issue") == "metastore":
        raise CliError(metastore_message(study))
    prior = _history(client, root, study)
    pilot = (study.get("claims_matrix") or {}).get("measurement_mode") == "pilot"
    if metastore_blocked(matched_reader_evidence(access, prior)):
        raise CliError(metastore_message(study))
    if access.get("restrictedSandbox") and access.get("state") == "expired":
        check = access.get("preflight") or {}
        if check.get("state") not in (None, "released", "blocked") or "cleanup" in (access.get("issue"), check.get("issue")):
            raise CliError(f"Check temporary access cleanup with eval status {study['study_id']} before continuing.")
        raise CliError(expired_reader_message(study["study_id"]))
    if protected:
        _require(pilot and kind in ("measurement", "known_answer"))
        known = prior[0] if len(prior) == 1 and prior[0].get("kind") == "known_answer" else {}
        if kind == "known_answer" and can_retry_reader_check(access, known):
            # Pin the failed run across the review. A different failure needs
            # its own decision even when both cleanups have completed.
            return [("known_answer", known["runId"])], access
        if (
            access["state"] != "approved" or access.get("issue")
            or kind == "known_answer" and (prior or access.get("preflight"))
            or kind == "measurement" and not reader_check_released(access, known.get("runId"))
        ):
            # Refuse on the original record. The explanation must describe
            # only the matching run, even if the retry never activated.
            diagnosis = reader_message(matched_reader_evidence(access, prior))
            raise CliError(
                (diagnosis + " " if diagnosis else "")
                + f"Check eval status {study['study_id']} for reader approval, the matching check and cleanup."
            )
    if pilot and kind == "measurement":
        if (
            not suite_digest or len(prior) != 1 or prior[0].get("kind") != "known_answer"
            or not prior[0].get("runId") or prior[0]["runId"] != preview.get("knownAnswerRun")
            or preview.get("calibrationRun") is not None
        ):
            raise CliError("This first readout needs a matching successful grader check. Check eval status.")
    seen = set()
    for row in prior:
        _require(
            isinstance(row, dict)
            and row.get("kind") in _CHECKS
            and row["kind"] not in seen
        )
        seen.add(row["kind"])
        if (
            row["status"] != "succeeded"
            or row["kind"] == kind
            or _CHECKS.index(row["kind"]) > _CHECKS.index(kind)
        ):
            raise CliError(
                "A submission already exists or is unresolved. Check eval status before continuing."
            )
        if (kind == "calibration" or pilot) and row["kind"] == "known_answer":
            check = row.get("grader") or {}
            if pilot and (
                type(check.get("falsePasses")) is not int or check["falsePasses"] != 0
                or not _money(check.get("upper"))
                or (any(not arm.get("reader_pair") and "ontology_search" in arm.get("mcp_tools", "").split(",") for arm in study["arms_plan"].get("arms", []))
                    and (row.get("access") or {}).get("state") != "verified")
                or (study["arms_plan"].get("ontology_domain") and (row.get("access") or {}).get("state") != "verified")
            ):
                raise CliError("Evidence for the grader or trial access is incomplete. Check the known-answer run.")
            if suite_digest and check.get("suiteDigest") != suite_digest:
                raise CliError(
                    "The known-answer check does not match the installed cases. "
                    "Reuse the setup in a new study and verify the current benchmark."
                )
            if check.get("state") == "insufficient_controls":
                raise CliError(
                    "Too few scored negative controls. At least 13 are required even with zero false passes."
                )
            if (
                check.get("state") != "eligible"
                or check.get("references") != preview["cases"]
                or check.get("tested", 0) < 13
                or not _money(check.get("upper"))
                or check["upper"] > 0.25
            ):
                raise CliError(
                    "Grader results are incomplete or failed. Review the known-answer check before calibration."
                )
        if kind == "measurement" and row["kind"] == "calibration":
            if (
                not row.get("runId")
                or str(preview.get("calibrationRun", "")).removeprefix("job-")
                != row["runId"]
            ):
                raise CliError(
                    "The latest consistency check has no matching receipt yet. Check eval status before measuring."
                )
    if kind == "calibration" and "known_answer" not in seen:
        raise CliError("Run eval known-answer first and wait for it to finish.")
    return [(r["kind"], r["runId"]) for r in prior], access


def _observed_run(client, root, study, kind, history):
    # Observing a same-revision launch does not prove which client caused it.
    try:
        rows = [r for r in _history(client, root, study) if r["kind"] == kind]
        if len(rows) == 1 and rows[0]["status"] in ("succeeded", "running", "failed"):
            run = rows[0].get("runId")
            if (kind, run) not in history and isinstance(run, str) and re.fullmatch(r"[1-9][0-9]{0,17}", run):
                return {
                    "state": "observed",
                    "kind": kind,
                    "studyId": study["study_id"],
                    "revision": study["revision_num"],
                    "runId": run,
                    "status": rows[0]["status"],
                    "next": "A matching launch is recorded. Check eval watch. No confirmation was repeated.",
                }
    except (CliError, KeyError, TypeError, AttributeError):
        pass
    raise CliError(_UNCERTAIN) from None


def _stage_control(args, client, root, study, control, params):
    slug = control.get("bundle_slug")
    rows = control.get("files")
    _require(
        isinstance(slug, str)
        and re.fullmatch("[a-f0-9]{12,32}", slug)
        and isinstance(rows, list)
        and len(rows) == 1
        and rows[0].get("relPath") == "instructions/CLAUDE.md"
        and params["job_key"] == "cap_harbor_regression"
    )
    expected = study["study_id"] + "-" + slug
    path = params["arms"][1].get("instructions_file")
    _require(
        isinstance(path, str)
        and re.fullmatch(
            r"/Volumes/[A-Za-z0-9_]+/cap_evals/study_config/instructions/"
            + expected
            + "/CLAUDE.md",
            path,
        )
    )
    pause = review(
        args,
        "Stage the planning-only calibration control",
        {
            "study": study["study_id"],
            "revision": study["revision_num"],
            "path": path,
            "instructions": text_field(rows[0].get("content")),
            "next": "Staging creates a file. Confirmation of the consistency run is separate.",
        },
        "stage control",
    )
    if pause:
        return pause
    staged = client.post(root + "/byo-config-stage", control).get("staged")
    _require(
        isinstance(staged, dict)
        and staged.get("study_id") == study["study_id"]
        and staged.get("bundle_slug") == slug
        and staged.get("combined_slug") == expected
        and staged.get("instructions_file") == path
    )


def _money(value):
    return type(value) in (float, int) and math.isfinite(value) and value >= 0


def _card(prepared, client, study, request, kind, mode):
    params = request["params"]
    card = prepared.get("card")
    _require(
        isinstance(card, dict)
        and card.get("studio_once") is True
        and not card.get("has_invisible_unicode")
        and card.get("job_key") == params["job_key"]
        and card.get("action_name") == request["action_name"]
        and card.get("suite") == params["suite"]
        and card.get("clicked_by", "").lower() == client.user.lower()
        and card.get("attempts") == params.get("attempts", 1)
        and card.get("n_concurrent") == params.get("n_concurrent", 1)
        and not card.get("dry_run")
        and not card.get("suites")
        and isinstance(prepared.get("confirm_token"), str)
        and prepared["confirm_token"]
    )
    binding = card.get("study_binding")
    _require(
        isinstance(binding, dict)
        and binding.get("measurement_mode") == (study.get("claims_matrix") or {}).get("measurement_mode")
        and all(binding.get(k) == v for k, v in _identity(study).items())
        and binding.get("study_run_kind")
        == ("measurement" if kind == "measurement" else "calibration")
    )
    if kind == "measurement":
        _require(
            _HEX.fullmatch(params.get("study_suite_digest", ""))
            and binding.get("study_suite_digest") == params["study_suite_digest"]
        )
    expected = []
    for arm in params.get("arms", []):
        public = dict(arm)
        if arm.get("command_env_allowlist"):
            public["command_env_allowlist"] = [
                entry.split("=", 1)[0].strip() for entry in arm["command_env_allowlist"]
            ]
        expected.append(public)
    _require(
        card.get("arms") == expected
        and bool(card.get("calibration_mode")) == (kind == "calibration")
    )
    summary = text_field(card.get("params_summary"))
    fields = summary.split()
    notes = card.get("trial_only_model_notes", [])
    markers = [f for f in fields if f.partition("=")[0] in READER_POLICY_FIELDS]
    _require(
        not READER_POLICY_FIELDS.intersection(card) and not READER_POLICY_FIELDS.intersection(binding)
        and summary == card["params_summary"]
        and markers == [_READER_MARKERS[key] for key in reader_flags(mode)]
        and isinstance(notes, list) and all(isinstance(note, str) for note in notes)
        and all(notes.count(notice) == sum(n.count(notice) for n in notes) == int(mode == key)
                for key, notice in _READER_NOTICES.items())
        and (mode not in RESTRICTED_MODES or notes[-1] == _READER_NOTICES[mode])
    )
    if protected_study(study):
        pair = study["arms_plan"]["arms"][0]["reader_pair"]
        _require([f for f in fields if f.startswith("isolated_readers=")] == ["isolated_readers=" + pair])
        if kind == "known_answer":
            _require([f for f in fields if f.startswith("verify_before_launch=")] == ["verify_before_launch=true"])
        else:
            _require(params["arms"] == study["arms_plan"]["arms"])
    for key, source in (
        ("effort", "reasoning_effort"),
        ("model", "model"),
        ("shipped_components", "shipped_components"),
    ):
        actual = [f for f in fields if f.startswith(key + "=")]
        _require(actual == ([key + "=" + params[source]] if params.get(source) else []))
    cost = card.get("estimated_cost_usd")
    _require(
        (cost is None or _money(cost))
        and card.get("requires_unknown_cost_ack") is (cost is None)
        and (kind != "known_answer" or cost == 0)
        and all(
            _money(card.get(k))
            for k in ("daily_spent_usd", "daily_cap_usd", "max_launch_usd")
        )
    )
    return card


def _review_details(study, preview, card, access):
    known = preview["kind"] == "known_answer"
    details = {
        "study": study["study_id"],
        "revision": study["revision_num"],
        "suite": card["suite"],
        "job": card["job_key"],
        "cases": preview["cases"],
        "setups": ["current"] + [a["name"] for a in card["arms"]],
        "attempts": card["attempts"],
        "workersPerSetup": card["n_concurrent"],
        "release": card["installed_release"],
        "installedInputs": card["installed_inputs_digest"],
        "configuration": text_field(card["params_summary"]),
        "caution": preview.get("caution"),
        "estimateUsd": card["estimated_cost_usd"],
        "basis": text_field(card["cost_basis_note"]),
        "spentOrReservedUsd": card["daily_spent_usd"],
        "dailyCapUsd": card["daily_cap_usd"],
        "launchCapUsd": card["max_launch_usd"],
        "counting": text_field(card["spend_counting_note"]),
        "expires": text_field(card["expires_at"]),
        "audit": text_field(card["audit_notice"]),
    }
    if protected_study(study):
        details["configuration"] = " ".join(
            field for field in details["configuration"].split() if not field.startswith("isolated_readers=")
        )
        if mode := reader_mode(access):
            details.update(reader_flags(mode))
            if not known:
                details["readerVisibility"] = reader_message(access)
    if known:
        details["compute"] = "Deterministic checks use compute. No model calls."
        if protected_study(study):
            details["readerCheck"] = READER_CHECK_NOTICE
        elif preview.get("pilot") and not card["study_binding"].get("ontology_access"):
            arms = study["arms_plan"].get("arms", [])
            if any(a.get("runtime_image") for a in arms):
                details["environment"] = (
                    "Check the pinned image and package and confirm absence in the control. "
                    "Two temporary Sandboxes use compute."
                )
            elif any(a.get("mcp_servers") for a in arms):
                details["environment"] = (
                    "Use a temporary Sandbox to discover tools on explicitly selected MCP services. "
                    "No tool invocation. Compute charges may apply."
                )
    elif details["cases"]:
        details["plannedTrials"] = (
            details["cases"] * card["attempts"] * len(details["setups"])
        )
    if card["requires_unknown_cost_ack"]:
        details["unknownCost"] = text_field(card["unknown_cost_warning"])
    if card.get("trial_only_model_notes"):
        details["modelNotes"] = [
            text_field(note) for note in card["trial_only_model_notes"]
        ]
    if card["study_binding"].get("ontology_access"):
        details["access"] = (
            "Check trial identity and Ontology tools in a temporary Sandbox. Compute charges may apply."
        )
        details["domain"] = (
            study["arms_plan"].get("ontology_domain") or "Tool discovery only"
        )
        if preview["kind"] == "measurement":
            details["lookup"] = (
                "A declared lookup must show a completed search or asset response in round one. "
                "An early stop can still incur charges. Tool activity alone earns no points."
                if any(r.get("lookup") for r in study["claims_matrix"]["rows"])
                else "No declared lookup. Availability cannot establish usage."
            )
    if any(arm.get("reader_pair") for arm in card["arms"]):
        details["readerCheck"] = (
            "Isolated readers require separately approved access. Both setups need a verified "
            "lookup in the first round. Early stops can still incur charges."
        )
    return details


def launch(args, client):
    root = "/api/cc/studies/" + study_id(args.study_id)
    kind = args.kind
    query = {"launch": kind, "benchmark": 1}
    if getattr(args, "workers", None):
        query["workers"] = args.workers
    detail = client.get(root, params=query)
    study = checked_study(detail, args.study_id)
    _require(
        study.get("status") in ("study_locked", "calibrated", "running", "completed")
        and all(
            _HEX.fullmatch(study.get(k) or "")
            for k in ("value_card_digest", "study_lock_digest")
        )
    )
    preview = detail.get("launch")
    _require(isinstance(preview, dict) and preview.get("kind") == kind)
    pilot = study["claims_matrix"].get("measurement_mode") == "pilot"
    _require((preview.get("pilot") is True) == pilot)
    if pilot:
        _require(kind in ("measurement", "known_answer") and "study_pilot" in getattr(client, "features", ()))
        _require(study["arms_plan"]["attempts"] in (1, 2) and bool(study["claims_matrix"].get("sealed_suite_digest")))
    request = preview["request"]
    params = request["params"]
    known = kind == "known_answer"
    _require(
        request.get("studio_once") is True
        and not any(READER_POLICY_FIELDS.intersection(row) for row in (preview, request, params, *params.get("arms", [])))
        and params.get("suite") == study["claims_matrix"]["suite_name"]
        and all(params.get(k) == v for k, v in _identity(study).items())
        and request.get("action_name")
        == ("launch_known_answer" if known else "launch_eval_run")
        and params.get("job_key")
        == ("cap_known_answer" if known else study["arms_plan"]["job_key"])
    )
    if not known:
        _require(
            params.get("study_run_kind") == kind
            and params.get("attempts") == study["arms_plan"]["attempts"]
        )
    suite_digest = None
    if params["suite"].startswith("envs/"):
        installed = detail.get("benchmark") or {}
        suite_digest = installed.get("suiteDigest")
        locked = study["claims_matrix"].get("sealed_suite_digest", suite_digest)
        if (
            not isinstance(suite_digest, str)
            or not _HEX.fullmatch(suite_digest)
            or locked != suite_digest
        ):
            raise CliError(
                "The installed tests changed or cannot be verified. Review the benchmark before launching."
            )
        names = [r["task_slug"] for r in study["claims_matrix"]["rows"]]
        _require(
            installed.get("state") == "ready"
            and preview["cases"] == len(names) > 0
            and sorted(installed.get("installed", [])) == sorted(names)
        )
    history, access = _check_history(client, root, study, preview, suite_digest)
    mode = reader_mode(access)
    if mode == "controlledQuery":
        plan = study["arms_plan"]
        if known:
            _require(not {"model", "reasoning_effort", "arms"}.intersection(params))
        else:
            _require(params.get("model") == plan["current_model"] and params.get("reasoning_effort") == "high"
                     and params.get("arms") == plan["arms"])
    caution = preview.get("caution") or ""
    _require(
        isinstance(caution, str)
        and all(caution.count(notice) == int(mode == key) for key, notice in _READER_NOTICES.items())
        and (not mode or caution.endswith(_READER_NOTICES[mode]))
    )
    if pilot:
        _require(suite_digest and (known or params.get("study_suite_digest") == suite_digest))
    if preview.get("control"):
        _require(kind == "calibration")
        pause = _stage_control(args, client, root, study, preview["control"], params)
        if pause:
            return pause
    prepared = client.post("/api/cc/actions/prepare", request)
    card = _card(prepared, client, study, request, kind, mode)
    if params["suite"].startswith("envs/"):
        _require(
            installed.get("inputsDigest") == card.get("installed_inputs_digest")
            and installed.get("release") == card.get("installed_release")
            and suite_digest == card["study_binding"].get("study_suite_digest")
        )
    _require(
        type(card.get("task_count")) is int
        and card["task_count"] == preview["cases"] > 0
        and _HEX.fullmatch(card.get("installed_release") or "")
        and _HEX.fullmatch(card.get("installed_inputs_digest") or "")
    )
    decision = review(
        args,
        "Review " + kind.replace("_", " "),
        _review_details(study, preview, card, access),
        "launch " + kind.replace("_", " "),
        SYNTHETIC_ATTESTATION if mode == "allowSyntheticNames" else "",
    )
    if decision:
        return decision
    confirmation = {"confirm_token": prepared["confirm_token"], "studio_once": True}
    if card["requires_unknown_cost_ack"]:
        pause = review(
            args,
            "Acknowledge unknown model charges",
            {
                "warning": text_field(card["unknown_cost_warning"]),
                "reservationUsd": card["max_launch_usd"],
            },
            "accept unknown cost",
        )
        if pause:
            return pause
        confirmation["acknowledge_unknown_cost"] = True
    _require(_check_history(client, root, study, preview, suite_digest) == (history, access))
    try:
        result = client.post("/api/cc/actions/confirm", confirmation)
    except CliError as exc:
        if getattr(exc, "status", None) in (400, 401, 403, 409, 422, 429):
            raise
        return _observed_run(client, root, study, kind, history)
    if (
        result.get("partial_launch")
        or result.get("action_name") != card["action_name"]
        or result.get("job_key") != card["job_key"]
        or not isinstance(result.get("run_id"), str)
        or not re.fullmatch(r"[1-9][0-9]{0,17}", result["run_id"])
    ):
        return _observed_run(client, root, study, kind, history)
    return {
        "state": "submitted",
        "studyId": study["study_id"],
        "revision": study["revision_num"],
        "kind": kind,
        "runId": result["run_id"],
        "next": f"eval watch {args.study_id}",
        **(
            {"auditWarning": "Check the recorded launch in Activity."}
            if result.get("audit_warning")
            else {}
        ),
    }
