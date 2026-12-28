"""Study revisions are append-only. Each human decision applies to exactly one revision."""

import json
from pathlib import Path
import re
import time

from .errors import CliError, safe_text
from .reader_plan import CONTROLLED_QUERY_NOTICE, METASTORE_BLOCK, RESTRICTED_SANDBOX_NOTICE
from .review import checked_study, render_decision, review, study_id, text_field
from .studio_design import checked_outcome, outcome_lines, same


def register(subparsers):
    for name, handler, summary in [
        (
            "design",
            design,
            "Review a study, its success criteria and the next decision",
        ),
        ("reuse", reuse, "Copy a setup to a new, unlocked study"),
        ("lock", lock, "Review and lock the success criteria"),
        ("seal", seal, "Review the installed benchmark and lock its measurement plan"),
        (
            "access",
            access,
            "Inspect the registered data readers or approve time-limited access",
        ),
    ]:
        p = subparsers.add_parser(name, help=summary)
        p.add_argument("study_id", type=study_id)
        if name == "reuse":
            p.add_argument("--attempts", type=int, choices=(1, 2), help="Use fewer attempts in the new draft only")
            p.add_argument(
                "--as", dest="new_id", type=study_id, required=True, help="New study ID"
            )
        if name == "seal":
            p.add_argument("--pilot", action="store_true", help="Descriptive first readout with grader checks and no paid consistency run")
            p.add_argument(
                "--domain", help="Exact published domain for an Ontology access check"
            )
            p.add_argument(
                "--setup",
                metavar="JSON",
                help="Review an explicit run setup from a local JSON file",
            )
        if name == "access":
            action = p.add_mutually_exclusive_group()
            action.add_argument(
                "--connect-group", action="store_true",
                help="Review workspace assignment for the empty, dedicated model group",
            )
            action.add_argument(
                "--prepare-readers",
                action="store_true",
                help="Check existing readers and prepare a private request. Protected questions use restricted Sandboxes by default",
            )
            policy = p.add_mutually_exclusive_group()
            policy.add_argument(
                "--controlled-query",
                action="store_true",
                help="Use the same read-only query tool for both protected Codex setups. Default under broad ownership",
            )
            policy.add_argument(
                "--allow-synthetic-names",
                action="store_true",
                help="Legacy synthetic option with --prepare-readers only. Requires narrow ownership and explicit attestation",
            )
            action.add_argument(
                "--register-readers",
                metavar="REQUEST.json",
                help="As the workspace administrator, review an exact private request and submit registration only",
            )
            action.add_argument(
                "--approve",
                action="store_true",
                help="Review the precise access and expiry before approving",
            )
        if name != "design":
            p.add_argument("--preview", action="store_true")
        p.set_defaults(handler=handler, render=render_design if name == "design" else render_decision)


def path_for(sid):
    return "/api/cc/studies/" + study_id(sid)


def design_file(path):
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("Duplicate key")
        return result

    try:
        location = Path(path)
        if not location.is_file() or location.is_symlink():
            raise ValueError("A regular file is required")
        with location.open("rb") as stream:
            body = stream.read(512 * 1024 + 1)
        if len(body) <= 512 * 1024:
            value = json.loads(body.decode("utf-8-sig"), object_pairs_hook=unique)
            json.dumps(value, allow_nan=False)
            if isinstance(value, dict):
                return value
    except (ValueError, OSError, RecursionError):
        pass
    raise CliError(
        "Choose a JSON object with unique fields in a regular file up to 512 KiB.",
        code=2,
    )


def _brief(study):
    cases = (study.get("claims_matrix") or {}).get("rows", [])
    checked_outcome(study.get("value_card"), cases)
    return {
        **({"measurementMode": "pilot"} if (study.get("claims_matrix") or {}).get("measurement_mode") == "pilot" else {}),
        "studyId": study["study_id"],
        "revision": study["revision_num"],
        "state": study["status"],
        "successCriteria": study.get("value_card"),
        "metrics": study.get("metrics"),
        "suite": (study.get("claims_matrix") or {}).get("suite_name"),
        "cases": cases,
        "environment": study.get("environment"),
        "setup": study.get("arms_plan"),
    }


def render_design(result: dict) -> str:
    card = result.get("successCriteria")
    outcome = checked_outcome(card, result.get("cases"))
    if not outcome:
        return render_decision(result)
    criteria = {key: value for key, value in card.items() if key != "business_outcome"}
    details = render_decision({**result, "successCriteria": criteria})
    return "\n".join([*outcome_lines(outcome), "", details])


def design(args, client):
    path = path_for(args.study_id)
    detail = client.get(path, params={"quality": 1})
    study = detail.get("study")
    if not isinstance(study, dict) or study.get("study_id") != args.study_id:
        raise CliError("Study identity changed. Reopen the saved study.")
    result = _brief(study)
    if detail.get("quality"):
        result["quality"] = detail["quality"]
    if (
        detail.get("canEdit")
        and study.get("owner_user", "").lower() == client.user.lower()
    ):
        info = readiness(client, study)
        result.update(
            nextAction=info.get("nextAction"),
            blockers=info.get("blockers"),
            suggestedSetup=info.get("suggestedPlan"),
        )
        if "environmentChecks" in info:
            result["environmentChecks"] = environment_checks(info["environmentChecks"])
    return result


def environment_checks(rows):
    fields = ("role", "resource", "status", "detail")
    if (not isinstance(rows, list) or len(rows) > 8
            or any(not isinstance(row, dict) or set(row) != set(fields)
                   or not all(isinstance(row[field], str) and 0 < len(row[field]) <= 256 for field in fields)
                   for row in rows)):
        raise CliError("Could not verify the study environment. Refresh the saved design.")
    return [{field: text_field(row[field]) for field in fields} for row in rows]


def readiness(client, study):
    result = client.get(path_for(study["study_id"]) + "/readiness")
    if (
        result.get("studyId") != study["study_id"]
        or result.get("revision") != study["revision_num"]
        or not isinstance(result.get("readiness"), dict)
    ):
        raise CliError(
            "Readiness belongs to a different study or revision. Reopen the study."
        )
    return result["readiness"]


def _receipt(client, result, sid, revision, state):
    study = result.get("study", {})
    if (
        study.get("study_id") != sid
        or study.get("revision_num") != revision
        or study.get("status") != state
        or study.get("owner_user", "").lower() != client.user.lower()
    ):
        raise CliError(
            "Could not confirm the saved change. Check eval status before continuing."
        )
    return {"studyId": sid, "revision": revision, "state": state}


def _copied_plan(plan, attempts):
    # The service trims each name and removes empty CSV entries on a
    # new draft. Only that normalization is allowed on the existing arms.
    arms = []
    for arm in plan["arms"]:
        saved = dict(arm)
        if "mcp_servers" in saved:
            values = [s.strip() for s in saved.pop("mcp_servers").split(",") if s.strip()]
            if values:
                saved["mcp_servers"] = ",".join(values)
        arms.append(saved)
    return {**plan, "arms":arms,"attempts": attempts}


def reuse(args, client):
    src = checked_study(client.get(path_for(args.study_id)), args.study_id)
    dest = study_id(args.new_id)
    if dest == src["study_id"]:
        raise CliError("Choose a new study ID.", code=2)
    paired = any(
        arm.get("reader_pair") for arm in (src.get("arms_plan") or {}).get("arms", [])
    )
    if paired and "reader_registration" not in getattr(client, "features", ()):
        raise CliError(
            "Start a new data comparison and register fresh reader access for that study."
        )
    payload = {
        "study_id": dest,
        "reuse_from": {"study_id": args.study_id, "revision_num": src["revision_num"]},
    }
    count = getattr(args, "attempts", None)
    if count is not None:
        if (
            "study_pilot" not in getattr(client, "features", ())
            or type(count) is not int or count not in (1, 2) or paired
            or not src.get("value_card") or not src.get("arms_plan")
            or not ((src.get("claims_matrix") or {}).get("suite_name") or "").startswith("envs/")
        ):
            raise CliError("Use a saved installed benchmark and a current Studio release to change attempts.")
        payload["attempts"] = count
    pause = review(
        args,
        "Create a fresh draft without copying scores, locks or proof receipts"
        + (". The reader setup is excluded. Register and approve a fresh pair." if paired else ""),
        {"newId": dest, "source": {**_brief(src), "setup": None} if paired else _brief(src),
         **({"attemptsInNewDraft": count, "scope": "All original questions and checks. Only the new draft changes."} if count else {})},
        "create " + dest,
    )
    if pause:
        return pause
    result = client.post("/api/cc/studies", payload)
    receipt = _receipt(client, result, dest, 1, "draft")
    copy = result["study"]
    if not same(
        checked_outcome(src.get("value_card")),
        checked_outcome(copy.get("value_card"), (copy.get("claims_matrix") or {}).get("rows")),
    ):
        raise CliError("Could not confirm the copied business outcome. Inspect the new draft before continuing.")
    if count:
        if (
            copy.get("arms_plan") != _copied_plan(src["arms_plan"], count)
            or copy.get("value_card") != {**src["value_card"], "planned_attempts": count}
            or copy.get("metrics") != src.get("metrics")
            or (copy.get("claims_matrix") or {}).get("measurement_mode") is not None
            or copy.get("study_lock_digest")
        ):
            raise CliError("The copied settings could not be confirmed. Inspect the new draft before continuing.")
    if paired:
        if copy.get("arms_plan") is not None or copy.get("study_lock_digest") or copy.get("card_locked_at"):
            raise CliError(
                "Could not confirm a fresh reader setup. Check the copied study before continuing."
            )
        if protected_study(src):
            # Reuse drops old proofs, never questions or their scoring bindings.
            source = src["claims_matrix"]
            copied = copy.get("claims_matrix") or {}
            original = [{k: v for k, v in row.items() if k != "proof_status"} for row in source["rows"]]
            if (copied.get("measurement_mode") is not None or copied.get("suite_name") != source.get("suite_name")
                    or not same(copied.get("rows"), original)):
                raise CliError("Could not confirm the original protected questions in the new draft. Review the copy.")
            return {**receipt, "next": f"Review the copied questions and prepare a fresh restricted Sandbox request "
                                     f"with eval access {dest} --prepare-readers."}
        return {**receipt, "next": f"Review the copied design and prepare fresh readers with studio resume {dest}."}
    return {**receipt, "next": "Review the copied design with eval design " + dest}


def lock(args, client):
    root = path_for(args.study_id)
    detail = client.get(root, params={"quality": 1})
    study = checked_study(detail, args.study_id)
    if study.get("status") != "draft" or not study.get("value_card"):
        raise CliError("Choose an editable study with saved success criteria.")
    rev = study["revision_num"]
    if not study["subject"].get("redaction_checked"):
        pause = review(
            args,
            "Verify the source is authorized and redacted before saving that review",
            {"subject": study["subject"], "design": _brief(study)},
            "reviewed source",
        )
        if pause:
            return pause
        updated = client.post(
            root + "/revisions",
            {
                "expected_revision": rev,
                "subject": {**study["subject"], "redaction_checked": True},
            },
        )
        _receipt(client, updated, args.study_id, rev + 1, "draft")
        rev += 1
        study = updated["study"]
    pause = review(
        args,
        "Lock the criteria. Drafting and paid launches remain separate.",
        {**_brief(study), "quality": detail.get("quality")},
        "lock criteria",
    )
    if pause:
        return pause
    result = client.post(
        root + "/lock-card",
        {"expected_revision": rev, "value_card": study["value_card"]},
    )
    receipt = _receipt(client, result, args.study_id, rev + 1, "card_locked")
    return {
        **receipt,
        "next": "Use eval prepare to check the suite or eval seal for an installed benchmark.",
    }


def _reviewed_benchmark(client, sid):
    detail = client.get(path_for(sid), params={"benchmark": 1})
    study = checked_study(detail, sid)
    snapshot = detail.get("benchmark", {})
    state = snapshot.get("state")
    if study.get("status") != "card_locked":
        raise CliError(
            "Review and lock the criteria on a draft first. Check eval status."
        )
    if state not in ("ready", "partial", "missing"):
        advice = {
            "manual": "Review the suite format, existing checks and environment with the benchmark owner.",
            "different": "The installed cases or scoring rules differ. Choose a new suite version.",
            "destination_conflict": (
                "The benchmark or a task name is already in use. "
                "Choose a new destination or ask the benchmark owner to resolve the conflict."
            ),
            "unproven": "The installed benchmark needs valid proof before continuing.",
        }
        raise CliError(
            advice.get(
                state,
                "Could not verify installed case metadata. Check the warehouse and access.",
            )
        )
    names = [r["task_slug"] for r in study["claims_matrix"]["rows"]]
    installed = snapshot.get("installed")
    if (
        not names
        or len(names) != len(set(names))
        or not isinstance(installed, list)
        or len(set(installed)) != len(installed)
        or not set(installed) <= set(names)
        or (state == "ready") != (len(installed) == len(names))
        or (state == "missing") != (not installed)
    ):
        raise CliError("Could not match this suite to the reviewed design.")
    return study, set(installed), snapshot.get("suiteDigest")


def benchmark(client, sid):
    study, installed, _ = _reviewed_benchmark(client, sid)
    return study, installed


READER_CHECK_NOTICE = (
    "Each separately confirmed known-answer check temporarily activates both readers and the protected grader. "
    "Readers join the dedicated model group only during use. The SQL engine checks each identity and membership. "
    "Studio verifies live access and isolation, removes the added access, then tests synthetic controls. "
    "No model calls. Compute charges may apply. Measurement needs separate confirmation and rechecks access."
)
# Keep the notice identical to the app's launch preview and broker card.
SYNTHETIC_NAMES_NOTICE = (
    "You confirmed this study uses synthetic data. Both readers must have equivalent visibility of known object names. "
    "Neither may see the other side’s data or definitions, or the answer key."
)
SYNTHETIC_SCOPE = (
    "Confirm only if this study uses synthetic data. Both readers may confirm known object names only with "
    "equivalent visibility. Neither may see data or definitions from the other side, or the answer key."
)
SYNTHETIC_ATTESTATION = "for synthetic data with equivalent known names only"
_PROFILE_MODES = {
    "allow_synthetic_names": "allowSyntheticNames", "restricted_sandbox": "restrictedSandbox",
    "controlled_query": "controlledQuery",
}
READER_POLICY_FIELDS = frozenset({
    *_PROFILE_MODES, *_PROFILE_MODES.values(), "synthetic_names", "restricted-sandbox", "allow-synthetic-names",
    "controlled-query", "broadMetastoreOwner", "broad_metastore_owner",
})
READER_NOTICES = {
    "allowSyntheticNames": SYNTHETIC_SCOPE, "restrictedSandbox": RESTRICTED_SANDBOX_NOTICE,
    "controlledQuery": CONTROLLED_QUERY_NOTICE,
}
RESTRICTED_MODES = ("restrictedSandbox", "controlledQuery")
_READER_ISSUES = {
    "metastore": METASTORE_BLOCK,
    "sandbox_scope": "Studio could not verify the restricted Sandbox scope. Check Sandbox support for restricted "
                     "SQL and AI Gateway access and confirm that direct catalog API access is denied.",
    "reader": "Check that both dedicated readers are active and assigned to this workspace.",
    "membership": "Model group membership was not verified. Allow time for account and workspace changes "
                  "to reach the SQL engine. Check the controller’s group manager role.",
    "execution": "The execution check failed. Check the SQL engine, warehouse access and effective model EXECUTE.",
    "credential": "Check the controller’s permission to manage short-lived reader credentials.",
    "identity": "The active identity could not be verified. Check the assigned reader and its workspace access.",
    "warehouse": "Check CAN_USE on the evaluation warehouse for the dedicated model group.",
    "model": "Check the model opt-in, kill switch and dedicated group assignment with setup --study.",
    "tools": "Check availability of the required read-only Ontology tools.",
    "isolation": "Check that each reader can see only its side and neither can see protected answers.",
    "metadata": "Known names were visible outside the approved scope or visibility differed between readers. "
                "Review metadata visibility with the data owner. No data read is implied.",
    "definition": "Studio could not rule out access to metadata beyond a known name. "
                  "Check access to object definitions through SQL, catalog APIs and tools before retrying.",
    "sql_definition": "SQL DESCRIBE succeeded for a restricted object. Read-only SQL permits this command even when "
                      "reading rows is denied. Review inherited metadata access before retrying.",
    "sql_columns": "The SQL information schema revealed restricted column metadata. "
                   "Review which columns the reader can discover before retrying.",
    "mcp_definition": "The MCP check could not confirm that restricted definitions were hidden. An Ontology lookup or search "
                      "can return objects a reader cannot query. Review access through the tool before retrying.",
    "grader": "Check the grader’s access to the registered reference and its version.",
    "access": "Check each reader’s approved data access and parent usage.",
    "approval": "Check the owner’s approval for this locked study.",
    "cleanup": "Removal of temporary access is unverified. Ask an admin to check it now.",
    "timeout": "The access window or check timed out.",
    "handoff": "The access handoff could not be verified.",
}
_CHECK_STATES = {
    "preparing": "Preparing temporary access for the known-answer check.",
    "checking": "Checking both readers, isolation and grader access. Studio waits for the SQL engine to see "
                "new group membership. This can take several minutes.",
    "running": "The live access check is running.",
    "cleaning": "Removing temporary access from the known-answer check.",
    "released": "Temporary access for the known-answer check was released.",
    "blocked": "The reader check failed.",
    "attention": "Reader cleanup needs administrator attention.",
}


def protected_study(study):
    return any("protected_answer" in r for r in (study.get("claims_matrix") or {}).get("rows", ()))


def paired_study(study):
    # A fresh or reused comparison has no pinned pair until the owner seals it.
    execution = (study.get("purpose_brief") or {}).get("execution") or {}
    arms = (study.get("arms_plan") or {}).get("arms") or []
    return execution.get("kind") == "data" or any(a.get("reader_pair") for a in arms)


def metastore_blocked(access):
    if access.get("issue") == "model":
        # Report the concrete setup failure before a possible ownership issue.
        return False
    check = access.get("preflight") or {}
    if access.get("state") in _CHECK_STATES:
        return access["state"] == "blocked" and access.get("issue") == "metastore"
    if isinstance(check, dict) and check:
        if check.get("state") not in ("blocked", "released") or check.get("issue") == "cleanup":
            return False
        if check.get("issue") == "metastore":
            return True
    return (access.get("broadMetastoreOwner") is True and access.get("restrictedSandbox") is not True
            and access.get("issue") != "cleanup" and
            (access.get("state") != "missing" or access.get("protectedGrading") is not True))


LEGACY_METASTORE_BLOCK = (
    "The existing reader profile cannot isolate metadata under broad metastore ownership. "
    "New service principals inherit the same authority. Reuse the study with eval reuse STUDY_ID --as NEW_ID. "
    "For fresh registration, run eval access NEW_ID --prepare-readers and review the restricted Sandbox scope."
)


def metastore_message(study):
    return LEGACY_METASTORE_BLOCK if protected_study(study) else METASTORE_BLOCK


def reader_setup_message(sid):
    return f"Check the reader model opt-in and dedicated group with setup --study {sid} before registration."


def expired_reader_message(sid):
    return (f"The full access window no longer fits. Use eval reuse {sid} --as NEW_ID, then "
            "eval access NEW_ID --prepare-readers to review a fresh request. The original study stays intact.")


def _window_expired(data):
    minutes, expires = data.get("minutes"), data.get("expiresAt")
    if (type(minutes) is not int or not 15 <= minutes <= 240
            or type(expires) is not int or not 0 < expires <= (1 << 53) - 1):
        raise CliError("Verify the registered access window and expiration before continuing.")
    return time.time() + minutes * 60 >= expires


def require_protected_study(study):
    """Studio validates the question schema. Scoped profiles require the protected pilot."""
    execution = (study.get("purpose_brief") or {}).get("execution") or {}
    matrix = study.get("claims_matrix") or {}
    rows = matrix.get("rows") if isinstance(matrix.get("rows"), list) else []
    draft = study.get("status") in ("draft", "card_locked") and not study.get("study_lock_digest")
    questions = [
        row["protected_answer"].get("question_id") for row in rows
        if isinstance(row, dict) and isinstance(row.get("protected_answer"), dict)
    ]
    if (
        execution.get("kind") != "data" or execution.get("verification") != "live_workspace"
        or execution.get("harness") not in ("codex", "claude-code")
        or not rows or len(questions) != len(rows)
        or not all(isinstance(q, str) and q for q in questions) or len(set(questions)) != len(rows)
        or matrix.get("measurement_mode") != (None if draft else "pilot")
        or (not draft and not re.fullmatch("[0-9a-f]{64}", study.get("study_lock_digest") or ""))
    ):
        raise CliError("This reader policy requires a data pilot with protected questions.")


def default_reader_mode(study, metadata):
    """Recommendation for a new protected request only. Never infer an existing policy."""
    execution = (study.get("purpose_brief") or {}).get("execution") or {}
    if metadata.get("broadMetastoreOwner") is True and execution.get("harness") == "codex":
        return "controlledQuery"
    return "restrictedSandbox"


def require_controlled_query(study, model):
    execution = (study.get("purpose_brief") or {}).get("execution") or {}
    saved = study.get("arms_plan") or {}
    if (execution.get("harness") != "codex" or not isinstance(model, str)
            or saved.get("reasoning_effort", "high") != "high" or saved.get("current_model", model) != model
            or saved.get("job_key", "cap_harbor_codex") != "cap_harbor_codex"
            or not re.fullmatch(r"openai/[a-z0-9_]{1,255}\.cap_gateway\.coding_astra", model)):
        raise CliError("Controlled query requires a protected Codex first readout with coding_astra and High reasoning.")


def reader_flags(mode):
    if mode == "controlledQuery":
        return {"restrictedSandbox": True, "controlledQuery": True}
    return {mode: True} if mode else {}


def reader_mode(data, *, private=False):
    """Recognize exact policy combinations only. A controlled query always requires a restricted Sandbox."""
    keys = READER_POLICY_FIELDS.intersection(data)
    if not private and data.get("broadMetastoreOwner") is True:
        keys = keys - {"broadMetastoreOwner"}
    if not keys:
        return None
    if keys <= (_PROFILE_MODES.keys() if private else READER_NOTICES.keys()) and all(data[k] is True for k in keys):
        public = {_PROFILE_MODES[k] for k in keys} if private else keys
        if public == set(RESTRICTED_MODES):
            return "controlledQuery"
        if len(public) == 1 and "controlledQuery" not in public:
            return next(iter(public))
    raise CliError("Check the reader policy. Use the exact supported fields and values for one scope.")


def _controlled_plan(study, plan):
    from .studio_setup import _SERVER, _TOOLS

    plan = plan if isinstance(plan, dict) else {}
    require_controlled_query(study, plan.get("current_model"))
    arms = plan.get("arms")
    if (
        plan.get("job_key") != "cap_harbor_codex" or plan.get("reasoning_effort") != "high"
        or set(plan) - {"job_key", "current_model", "reasoning_effort", "attempts", "n_concurrent", "shipped_components", "arms"}
        or plan.get("shipped_components", "none") != "none"
        or not isinstance(arms, list) or len(arms) != 1 or not isinstance(arms[0], dict)
        or not isinstance(arms[0].get("reader_pair"), str) or not re.fullmatch("[0-9a-f]{64}", arms[0]["reader_pair"])
        or arms[0] != {"name": "modeled-data", "reader_pair": arms[0]["reader_pair"],
                        "mcp_servers": _SERVER, "mcp_tools": _TOOLS}
    ):
        raise CliError("Verify the controlled query reader pair, Ontology tools and Codex High setup.")


def _review_mode(data, study):
    mode = reader_mode(data)
    plan = data.get("plan")
    if isinstance(plan, dict) and any(READER_POLICY_FIELDS.intersection(part)
                                      for part in (plan, *(plan.get("arms") or [])) if isinstance(part, dict)):
        raise CliError("The reader policy must be bound by the registered pair digest.")
    if not mode:
        return None
    require_protected_study(study)
    if mode == "controlledQuery":
        _controlled_plan(study, study.get("arms_plan") if study.get("study_lock_digest") else plan)
    if data.get("state") == "missing" and not data.get("preflight"):
        raise CliError("A missing registration cannot establish the reader policy.")
    # A controller status can outlive the registered profile. Only a full
    # review of both existing readers can authorize a decision.
    if data["state"] in ("available", "approved"):
        readers = data.get("readers")
        arms = plan.get("arms") if isinstance(plan, dict) else None
        if (
            data.get("protectedGrading") is not True
            or not isinstance(readers, list) or len(readers) != 2
            or not all(isinstance(reader, dict) and reader.get("mode") == "existing" for reader in readers)
            or not isinstance(data.get("pair"), str) or not re.fullmatch("[0-9a-f]{64}", data["pair"])
            or not isinstance(arms, list) or len(arms) != 1 or not isinstance(arms[0], dict)
            or arms[0].get("reader_pair") != data["pair"]
            or (study.get("study_lock_digest") and not same(plan, study.get("arms_plan")))
        ):
            raise CliError("Verify the protected question study and its two existing readers before continuing.")
    return mode


def reader_status(data, study):
    """Only controller codes, timing and the public Job run can enter a status snapshot."""
    if not isinstance(data, dict) or data.get("state") not in (
        "missing", "unavailable", "expired", "changed", "available", "approved", *_CHECK_STATES
    ):
        raise CliError("Could not verify reader status. Review access before continuing.")
    result = {"state": data["state"]}
    mode = _review_mode(data, study)
    if data.get("broadMetastoreOwner") is True:
        result["broadMetastoreOwner"] = True
    if data["state"] == "missing" and data.get("protectedGrading") is True:
        require_protected_study(study)
        result["protectedGrading"] = True
        if not mode and not study.get("study_lock_digest"):
            result["defaultForProtectedQuestions"] = READER_NOTICES[default_reader_mode(study, data)]
        if data.get("modelPolicy") in ("enabled", "not_enabled", "unverified"):
            result["modelPolicy"] = data["modelPolicy"]
    if mode in RESTRICTED_MODES and data["state"] in ("available", "approved"):
        if _window_expired(data):
            result["state"] = "expired"
        result.update(minutes=data["minutes"], expiresAt=data["expiresAt"])
    if mode:
        result.update(reader_flags(mode))
        if "seconds" in data:
            if type(data["seconds"]) is not int or not 0 <= data["seconds"] <= 14400:
                raise CliError("Could not verify reader preparation time.")
            result["seconds"] = data["seconds"]
    if data["state"] == "approved" and protected_study(study):
        plan = study.get("arms_plan") or {}
        arms = plan.get("arms") or []
        if (
            data.get("protectedGrading") is not True or len(arms) != 1
            or not isinstance(data.get("pair"), str) or not re.fullmatch("[0-9a-f]{64}", data["pair"])
            or data["pair"] != arms[0].get("reader_pair") or not same(data.get("plan"), plan)
        ):
            result["state"] = "changed"
    if "issue" in data:
        result["issue"] = data["issue"]
    if "preflight" in data:
        check = data["preflight"]
        if (
            not isinstance(check, dict)
            or set(check) - {"run", "state", "issue", "side", "seconds", "visibility"}
            or not isinstance(check.get("run"), str)
            or not re.fullmatch(r"[1-9][0-9]{0,17}", check["run"])
            or not isinstance(check.get("state"), str) or check["state"] not in _CHECK_STATES
            or type(check.get("seconds")) is not int or not 0 <= check["seconds"] <= 14400
            or ("side" in check and check["side"] not in ("current", "modeled-data"))
        ):
            raise CliError("Could not verify the reader check. Review access before continuing.")
        result["preflight"] = dict(check)
    for row in (data, result.get("preflight", {})):
        if "visibility" in row and (
            not mode or row["state"] not in _CHECK_STATES or row["visibility"] not in ("hidden", "names_only")
            or mode in RESTRICTED_MODES and row["visibility"] != "hidden"
        ):
            raise CliError("Could not verify reader visibility. Check reader access before continuing.")
        if mode and row.get("state") == "released" and (
            "visibility" not in row or "issue" in row or "side" in row
        ):
            raise CliError("Could not verify the released reader check and its visibility result.")
    if "visibility" in data:
        result["visibility"] = data["visibility"]
    if any("issue" in row and (not isinstance(row["issue"], str) or row["issue"] not in _READER_ISSUES)
           for row in (result, result.get("preflight", {}))):
        raise CliError("Could not verify the reader diagnosis. Review access before continuing.")
    # A measurement's own progress and cleanup take precedence over a
    # previous check, even if its terminal diagnosis is still present.
    if result["state"] in _CHECK_STATES and result.get("preflight", {}).get("issue") == "metastore":
        del result["preflight"]
    if metastore_blocked(data):
        if data.get("broadMetastoreOwner") is True and mode not in RESTRICTED_MODES:
            result.update(state="blocked", issue="metastore")
        if protected_study(study):
            result["protectedGrading"] = True
    return result


def matched_reader_evidence(access, launches):
    """A retry may end before activation. Never attribute old evidence to it."""
    check = access.get("preflight", {})
    if check.get("state") not in {"blocked", "released"} or check.get("issue") == "cleanup":
        return access
    known = [row for row in launches or () if row.get("kind") == "known_answer"]
    if (len(known) == 1 and known[0].get("runId") == check["run"]
            and (known[0].get("status") == "failed"
                 or (known[0].get("status") == "succeeded" and check["state"] == "released"))):
        return access
    result = {k: v for k, v in access.items() if k != "preflight"}
    if not launches and result["state"] in {"available", "approved"} and not result.get("issue"):
        # Do not confuse stale evidence with a first launch.
        result["state"] = "unavailable"
    return result


def current_reader_status(client, data, study):
    """Verify terminal evidence only where the client has no launch history yet."""
    checked = reader_status(data, study)
    check = checked.get("preflight", {})
    if check.get("state") not in {"blocked","released"} or check.get("issue") == "cleanup":
        return checked
    from .launch import _history

    try:
        launches = _history(client, path_for(study["study_id"]), study)
        matched = matched_reader_evidence(checked, launches)
        if "preflight" in matched or matched.get("issue") == "metastore":
            return matched
    except (CliError, KeyError, TypeError, ValueError, AttributeError):
        pass
    return {"state":"unavailable"}


def reader_message(access):
    if metastore_blocked(access):
        return LEGACY_METASTORE_BLOCK if access.get("protectedGrading") else METASTORE_BLOCK
    check = access.get("preflight") or {}
    parts = []
    if access.get("restrictedSandbox"):
        parts.append(READER_NOTICES[reader_mode(access)])
    elif access.get("defaultForProtectedQuestions"):
        parts.append(access["defaultForProtectedQuestions"])
    if access.get("allowSyntheticNames"):
        parts.append("The owner attested to synthetic data. Only equivalent visibility of known names is allowed. "
                     "Data and definitions from the other side and the answer key remain restricted.")
    if check:
        parts.append(_CHECK_STATES[check["state"]])
        if check.get("side"):
            parts.append("Current data." if check["side"] == "current" else "Modeled data.")
        if check["seconds"] and check["state"] == "released" and not check.get("issue"):
            unit = "second" if check["seconds"] == 1 else "seconds"
            parts.append(f"Access preparation took {check['seconds']} {unit}.")
    for row in (check, access):
        if row.get("state") == "released" and row.get("visibility"):
            phase = "Known-answer check" if row is check else "Measurement"
            outcome = ("restricted names stayed hidden" if row["visibility"] == "hidden"
                       else "both readers had equivalent visibility of known names only")
            parts.append(f"{phase} verified that {outcome}.")
            if access.get("restrictedSandbox"):
                parts.append("Access verification and cleanup do not measure answer quality.")
        if row.get("issue"):
            if access.get("controlledQuery") and row["issue"] == "sandbox_scope":
                parts.append("Studio could not verify the restricted Sandbox scope. Check that agent commands have "
                             "only AI Gateway access and only the trusted runner can query approved tables. Confirm cleanup.")
            else:
                parts.append(_READER_ISSUES[row["issue"]])
    return " ".join(parts)


def definition_recovery(study, access):
    """Offer a separate review only after a blocked, matched V4 check or measurement."""
    check = access.get("preflight") or {}
    blocked = access if access["state"] == "blocked" else check
    if (not access.get("restrictedSandbox") or access.get("controlledQuery")
            or (study.get("purpose_brief") or {}).get("execution", {}).get("harness") != "codex"
            or access["state"] not in ("approved", "blocked") or blocked.get("state") != "blocked"
            or check.get("state") not in (None, "blocked") or "cleanup" in (check.get("issue"), access.get("issue"))
            or blocked.get("issue") not in ("definition", "sql_definition", "sql_columns", "mcp_definition")):
        return None
    return (
        f"After confirming cleanup, keep the original study intact. Use eval reuse {study['study_id']} --as NEW_ID, "
        "then eval access NEW_ID --prepare-readers --controlled-query. Review the tool change and register the "
        "readers again. Lock and seal the new study, approve access and confirm each launch separately. "
        + CONTROLLED_QUERY_NOTICE
    )


def reader_check_released(access, run):
    check = access.get("preflight") or {}
    return (access["state"] == "approved" and not access.get("issue") and check.get("state") == "released"
            and not check.get("issue") and not check.get("side") and check.get("run") == run
            and (not access.get("allowSyntheticNames") or check.get("visibility") in ("hidden", "names_only"))
            and (not access.get("restrictedSandbox") or check.get("visibility") == "hidden"))


def can_retry_reader_check(access, known):
    check = access.get("preflight") or {}
    return (
        access["state"] == "approved" and not access.get("issue")
        and known.get("status") == "failed" and "run" in check and check["run"] == known.get("runId")
        and (reader_check_released(access, known["runId"])
             or check["state"] == "blocked" and check.get("issue") in _READER_ISSUES
             and check["issue"] not in ("cleanup", "metastore"))
    )


def _readers(client, study):
    access = client.get(path_for(study["study_id"]) + "/reader-access")
    if (
        not isinstance(access, dict)
        or access.get("studyId") != study["study_id"]
        or type(access.get("revision")) is not int
        or access.get("revision") != study["revision_num"]
    ):
        raise CliError("The reader review is stale. Check the registered readers.")
    owner = study.get("owner_user")
    if reader_mode(access) and (
        not isinstance(owner, str) or owner.lower() != client.user.lower()
        or (study.get("study_lock_digest") and study.get("study_locked_by") != owner)
    ):
        raise CliError("Verify the signed-in owner of this protected study.")
    return access


def check_reader_options(args):
    synthetic = getattr(args, "allow_synthetic_names", False)
    controlled = getattr(args, "controlled_query", False)
    if synthetic and controlled:
        raise CliError("Choose only one reader policy with --prepare-readers.", code=2)
    if (synthetic or controlled) and (
        not getattr(args, "prepare_readers", False) or getattr(args, "approve", False)
        or getattr(args, "connect_group", False) or getattr(args, "register_readers", None) is not None
    ):
        option = "--controlled-query" if controlled else "--allow-synthetic-names"
        raise CliError(f"Use {option} only with --prepare-readers.", code=2)


def access(args, client):
    check_reader_options(args)
    root = path_for(args.study_id)
    study = checked_study(client.get(root), args.study_id)
    data = _readers(client, study)
    if metastore_blocked(data) and (
        getattr(args, "approve", False) or getattr(args, "connect_group", False) or getattr(args, "prepare_readers", False)
        or getattr(args, "register_readers", None) is not None
    ):
        raise CliError(metastore_message(study))
    if getattr(args, "connect_group", False):
        from .reader_group import connect

        return connect(args, client, study, data)
    if getattr(args, "register_readers", None) is not None:
        from .reader_request import register_readers

        return register_readers(args, client, study, data)
    if getattr(args, "prepare_readers", False):
        from .reader_request import prepare_readers

        return prepare_readers(args, client, study, data)
    status = current_reader_status(client, data, study)
    mode = reader_mode(status)
    if mode in RESTRICTED_MODES and status["state"] == "expired" and args.approve:
        raise CliError(expired_reader_message(args.study_id))
    if not args.approve:
        message = metastore_message(study) if metastore_blocked(status) else reader_message(status)
        if status["state"] != data["state"] and status["state"] != "expired" and not metastore_blocked(status):
            raise CliError("Could not match reader access to this study and its latest run. Review eval status before continuing.")
        public = ({"studyId": args.study_id, "revision": data["revision"], **status}
                  if mode or metastore_blocked(status) else data)
        if recovery := definition_recovery(study, status):
            public["next"] = recovery
        if mode in RESTRICTED_MODES and not status.get("issue") and not status.get("preflight"):
            if status["state"] == "expired":
                public["next"] = expired_reader_message(args.study_id)
            elif status["state"] == "available" and study["status"] == "study_locked":
                public["next"] = f"Review temporary access with eval access {args.study_id} --approve."
        return {**public, **({"diagnosis": message} if message else {})}
    if (
        study["status"] != "study_locked"
        or data["state"] != "available"
        or data.get("issue") or data.get("preflight")
        or not re.fullmatch("[0-9a-f]{64}", data.get("pair") or "")
        or not data.get("expiresAt")
        or len(data.get("readers", [])) != 2
        or data.get("plan") != study["arms_plan"]
    ):
        raise CliError("Review the sealed study and the registered access pair first.")
    grading = protected_study(study)
    if data.get("protectedGrading") is not (True if grading else None) or (
        grading and (len(study["arms_plan"]["arms"]) != 1 or study["arms_plan"]["arms"][0].get("reader_pair") != data["pair"])
    ):
        raise CliError("Check the registered grader against the sealed questions before approving.")
    pause = review(
        args,
        ("Approve temporary access for verification and one measurement. " + READER_CHECK_NOTICE +
         " Only cap-eval receives temporary parent usage and SELECT on the one registered reference. "
         "Studio removes only added permissions and credentials after each use. Approval starts no work.")
        if grading else "Approve temporary access for one measurement. This does not launch it.",
        {**data, "visibilityScope": READER_NOTICES[mode]} if mode else data,
        "approve access",
        SYNTHETIC_ATTESTATION if mode == "allowSyntheticNames" else "",
    )
    if pause:
        return pause
    if mode:
        current = checked_study(client.get(root), args.study_id, study["revision_num"])
        if not same(current, study) or not same(_readers(client, current), data):
            raise CliError("The reader review changed. Reopen the study and review access again.")
        if mode in RESTRICTED_MODES and _window_expired(data):
            raise CliError(expired_reader_message(args.study_id))
    choice = reader_flags(mode)
    result = client.post(
        root + "/reader-access",
        {"revision": study["revision_num"], "pair": data["pair"], "approve": True,
         **({"protectedGrading": True, "verifyBeforeLaunch": True} if grading else {}), **choice},
    )
    if (
        result.get("state") != "approved"
        or result.get("issue")
        or (grading and (result.get("studyId") != args.study_id or result.get("protectedGrading") is not True))
        or result.get("pair") != data["pair"]
        or result.get("revision") != study["revision_num"]
        or _review_mode(result, study) != mode
        or (mode and not same(result, {**data, "state": "approved"}))
    ):
        raise CliError("Check the current reader review before trying again.")
    return {
        "state": "approved",
        "studyId": args.study_id,
        "expiresAt": data["expiresAt"],
        **choice,
        **({"next": f"Review and confirm eval known-answer {args.study_id} separately."} if grading else {}),
    }


def seal(args, client):
    root = path_for(args.study_id)
    study, installed, digest = _reviewed_benchmark(client, args.study_id)
    if len(installed) != len(study["claims_matrix"]["rows"]):
        raise CliError(
            "Prepare, prove and install the remaining cases before sealing the measurement."
        )
    if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise CliError(
            "Could not verify the installed task version. Refresh the benchmark before sealing."
        )
    data = (study.get("purpose_brief") or {}).get("execution", {}).get("kind") == "data"
    plan = design_file(args.setup) if args.setup else study.get("arms_plan")
    mode = None
    if data:
        readers = _readers(client, study)
        if metastore_blocked(readers):
            raise CliError(metastore_message(study))
        mode = _review_mode(readers, study)
        if (
            readers.get("state") != "available"
            or not readers.get("plan")
            or (plan and plan != readers["plan"])
        ):
            raise CliError(
                "Confirm the registered pair with eval access before sealing the setup."
            )
        plan = readers["plan"]
    if not plan:
        info = readiness(client, study)
        plan = info.get("suggestedPlan")
        if not plan:
            raise CliError(
                "A complete setup is required. "
                + safe_text(info.get("nextAction") or "Review eval design.")
            )
    if not isinstance(plan.get("arms"), list):
        raise CliError("Review the planned setups before sealing.")
    plan = {**plan, "arms": [a for a in plan["arms"] if a != {"name": "current"}]}
    domain = getattr(args, "domain", None)
    targeted = any(
        "ontology_search" in (arm.get("mcp_tools") or "").split(",")
        for arm in plan["arms"]
    )
    if domain is not None:
        if (
            data
            or not domain.strip()
            or domain != domain.strip()
            or safe_text(domain) != domain
            or not targeted
        ):
            raise CliError(
                "Use the exact published domain name only with an Ontology tool setup."
            )
        plan = {**plan, "ontology_domain": domain}
    protected = data and readers.get("protectedGrading") is True and all(
        row.get("protected_answer") for row in study["claims_matrix"]["rows"]
    )
    pilot = getattr(args, "pilot", False) or protected
    if pilot:
        card = study.get("value_card") or {}
        if (
            (data and not protected) or "study_pilot" not in getattr(client, "features", ())
            or not study["claims_matrix"]["suite_name"].startswith("envs/")
            or type(plan.get("attempts")) is not int or plan["attempts"] not in (1, 2)
            or card.get("planned_attempts") != plan["attempts"]
            or not card.get("claims")
            or any(c.get("estimand") != "fixed_suite" for c in card["claims"])
            or any(a.get("reader_pair") for a in plan["arms"]) != protected
        ):
            raise CliError("First readout needs one or two attempts on fixed, verified cases. Use full confirmation for separate readers.")
    pause = review(
        args,
        "Seal this measurement plan against the proven suite. No runs will start.",
        {
            **_brief(study),
            "setup": plan,
            "provenCases": len(installed),
            "suiteDigest": digest,
            **(reader_flags(mode) if mode == "controlledQuery" else {}),
            **({"visibilityScope": READER_NOTICES[mode]} if mode else {}),
            **({
                "measurementMode": "pilot",
                "plannedTrials": len(installed) * plan["attempts"] * (1 + len(plan["arms"])),
                "evidence": "Descriptive only. Verify graders and access before launch. No paid consistency run or promotion.",
            } if pilot else {}),
            **(
                {
                    "access": "Tool discovery only. Use --domain to check a specific domain as the trial identity."
                }
                if targeted and not plan.get("ontology_domain") and not data
                else {}
            ),
        },
        "seal plan",
    )
    if pause:
        return pause
    if mode in RESTRICTED_MODES and not same(_readers(client, study), readers):
        raise CliError("The restricted reader profile changed. Review the registered pair before sealing.")
    result = client.post(
        root + "/lock-study",
        {
            "expected_revision": study["revision_num"],
            "expected_suite_digest": digest,
            **({"measurement_mode": "pilot"} if pilot else {}),
            "arms_plan": plan,
        },
    )
    receipt = _receipt(
        client, result, args.study_id, study["revision_num"] + 1, "study_locked"
    )
    sealed = result["study"].get("claims_matrix") or {}
    if mode in RESTRICTED_MODES and (
        not same(result["study"].get("arms_plan"), plan)
        or not same(sealed.get("rows"), study["claims_matrix"]["rows"])
    ):
        raise CliError("Could not confirm the restricted reader pair and questions in the sealed study.")
    if sealed.get("sealed_suite_digest") != digest or sealed.get("measurement_mode") != ("pilot" if pilot else None):
        raise CliError(
            "Could not confirm the locked benchmark version. Check the saved study before continuing."
        )
    return {
        **receipt,
        "next": "Review temporary reader access."
        if data
        else f"eval known-answer {args.study_id}",
    }
