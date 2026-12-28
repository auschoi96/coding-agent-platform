"""Human-only reader review and registration. Keep operator input out of model turns."""

import hashlib
import json
import os
import re
from pathlib import Path
import sys
import tempfile
import time
from contextlib import closing

from databricks.sdk.errors import NotFound, PermissionDenied
from databricks.sdk.service import jobs

from .design import (
    READER_NOTICES, READER_POLICY_FIELDS, RESTRICTED_MODES, SYNTHETIC_ATTESTATION, _review_mode,
    default_reader_mode, metastore_blocked, metastore_message, reader_flags, reader_mode, reader_setup_message,
    require_controlled_query, require_protected_study,
)
from .errors import CliError, safe_text
from .intake import check_text
from .reader_plan import PREPARE_RESTRICTED
from .review import checked_study, interactive, review, study_id
from .transport import _WorkspaceAdapter, _human, _object, _sdk_call, _workspace

_CHANGED = (
    "The study, reader policy or signed-in workspace changed. Reopen the study and check the pair again."
)
_FRESH_CONTROLLED = (
    "Broad ownership requires a fresh controlled query review for a new protected Codex registration. "
    "Use eval access STUDY_ID --prepare-readers --controlled-query."
)


def _read_field(prompt):
    print(prompt, file=sys.stderr, flush=True)
    try:
        value = input().strip()
    except EOFError:
        value = ""
    if not value:
        raise CliError("Reader setup stopped. No access changed.")
    if len(value) > 512 or not value.isprintable() or safe_text(value) != value:
        raise CliError("Enter only a name, without credentials or control characters.")
    check_text(value)
    return value


def _inputs():
    print(
        "Local review only. Enter exact names for the two dedicated service principals and their approved catalogs. "
        "Never enter credentials. Blank input stops the review.",
        file=sys.stderr,
    )
    current = (_read_field("Current reader display name"), _read_field("Current catalog"))
    modeled = (_read_field("Modeled reader display name"), _read_field("Modeled catalog"))
    protected = []
    while True:
        name = _read_field(
            "Protected table or view, as catalog.schema.object. Enter done after the last one."
        )
        if name == "done" and protected:
            break
        if name == "done" or len(protected) >= 62:
            raise CliError(
                "List at least one protected reference and at most 64 objects across the full comparison."
            )
        protected.append(name)
    duration = _read_field("Minutes of access to request for a later approved run, from 15 to 240")
    if not duration.isascii() or not duration.isdigit() or not 15 <= int(duration) <= 240:
        raise CliError("Choose 15 to 240 minutes, including preflight and cleanup.")
    return current, modeled, protected, int(duration)


def _plan(args, client, registration, sid, fields, expiry, *, restricted_sandbox=None, controlled_query=None):
    from .reader_plan import build_reader_plan

    with _sdk_call(), closing(_WorkspaceAdapter()) as adapter:
        ws = _workspace(args.profile, adapter)
        if (
            ws.config.host != client.workspace_url
            or str(ws.get_workspace_id()) != client.workspace_id
            or _human(ws) != client.user
        ):
            raise CliError(_CHANGED)
        current, modeled, protected, minutes = fields
        return build_reader_plan(
            ws,
            {key: value for key, value in registration.items() if key not in ("protectedGrading", "broadMetastoreOwner")},
            sid,
            current,
            modeled,
            protected,
            minutes=minutes,
            expires_at=expiry,
            now=int(time.time()),
            protected_grading=registration.get("protectedGrading") is True,
            restricted_sandbox=restricted_sandbox,
            controlled_query=controlled_query,
        )


def _private_copy(sid, body):
    try:
        folder = Path(tempfile.mkdtemp(prefix=".harnessops-readers-", dir=Path.home()))
        file = folder / (sid + ".json")
        with os.fdopen(os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as stream:
            stream.write(body)
        if file.read_bytes() != body:
            raise OSError
        return file
    except OSError:
        raise CliError("Could not verify a private local request. Check your home directory.") from None


def _scope(client, study, access):
    sid = study_id(study["study_id"])
    path = "/api/cc/studies/" + sid
    if (
        study.get("status") not in ("draft", "card_locked")
        or study.get("owner_user", "").lower() != client.user
        or ((study.get("purpose_brief") or {}).get("execution") or {}).get("kind") != "data"
        or study.get("study_lock_digest")
    ):
        raise CliError("Open your own unsealed comparison of current and modeled data.")
    if access.get("state") != "missing":
        raise CliError(
            "Review the existing reader status with eval access. A registration cannot be overwritten."
        )
    registration = access.get("registration")
    if (
        not isinstance(registration, dict)
        or "protectedGrading" in registration
        or READER_POLICY_FIELDS.intersection(registration) or reader_mode(access)
        or registration.get("workspace") != client.workspace_id
        or registration.get("suite") != (study.get("claims_matrix") or {}).get("suite_name")
        or access.get("revision") != study.get("revision_num")
        or access.get("studyId") != sid
    ):
        raise CliError(_CHANGED)
    rows = (study.get("claims_matrix") or {}).get("rows", [])
    if any("protected_answer" in row for row in rows):
        if not all("protected_answer" in row for row in rows) or access.get("protectedGrading") is not True:
            raise CliError(_CHANGED)
        registration = {**registration, "protectedGrading": True}
    elif access.get("protectedGrading") is not None:
        raise CliError(_CHANGED)
    if metastore_blocked(access):
        raise CliError(metastore_message(study))
    if access.get("broadMetastoreOwner") is True:
        registration = {**registration, "broadMetastoreOwner": True}
    return sid, path, registration


def _same(client, path, study, access):
    current = checked_study(client.get(path), study["study_id"], study["revision_num"])
    if _canonical(current) != _canonical(study) or _canonical(client.get(path + "/reader-access")) != _canonical(access):
        raise CliError(_CHANGED)


def _canonical(value):
    return json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    ).encode()


def _review_plan(args, client, study, registration, fields, expiry, mode):
    """Rebuild every field from verified metadata except the explicit human choice."""
    from .reader_plan import _UUID

    restricted = mode in RESTRICTED_MODES
    if registration.get("broadMetastoreOwner") and not restricted:
        raise CliError(PREPARE_RESTRICTED)
    if mode:
        require_protected_study(study)
        if registration.get("protectedGrading") is not True:
            raise CliError(_CHANGED)
    if mode == "controlledQuery":
        require_controlled_query(study, registration.get("model"))
    elif restricted and default_reader_mode(study, registration) == "controlledQuery":
        raise CliError(_FRESH_CONTROLLED)
    profile, report = _plan(args, client, registration, study["study_id"], fields, expiry,
                            **({"restricted_sandbox": True} if restricted else {}),
                            **({"controlled_query": True} if mode == "controlledQuery" else {}))
    # Local inventory can discover broad ownership even when Studio had no hint.
    # A previously saved file must never be rewritten under a new policy.
    if restricted and default_reader_mode(study, report) == "controlledQuery":
        if mode != "controlledQuery" and getattr(args, "register_readers", None) is not None:
            raise CliError(_FRESH_CONTROLLED)
        mode = "controlledQuery"
    if reader_mode(profile, private=True) != (mode if restricted else None):
        raise CliError(_CHANGED)
    if mode == "controlledQuery":
        require_controlled_query(study, profile.get("model"))
        if profile["model"] != registration.get("model"):
            raise CliError(_CHANGED)
    if mode:
        readers = profile["readers"]
        if (len(readers) != 2 or len(profile["protected"]) != 1
                or not re.fullmatch(_UUID, (profile.get("grading") or {}).get("table_id", ""))
                or any("temporary_group_id" in reader or not re.fullmatch(_UUID, reader.get("application_id", ""))
                       for reader in readers)
                or readers[0]["application_id"] == readers[1]["application_id"]):
            raise CliError("Use two existing readers and one protected grading table for protected questions.")
    if mode == "allowSyntheticNames":
        profile = {**profile, "allow_synthetic_names": True}
    return profile, report


def prepare_readers(args, client, study, access):
    sid, path, registration = _scope(client, study, access)
    synthetic = getattr(args, "allow_synthetic_names", False)
    controlled = getattr(args, "controlled_query", False)
    if controlled is not False and (
        controlled is not True or synthetic or not getattr(args, "prepare_readers", False)
        or registration.get("protectedGrading") is not True
    ):
        raise CliError("Use --controlled-query only to prepare a protected Codex first readout.")
    if synthetic is not False:
        if synthetic is not True or not getattr(args, "prepare_readers", False) or registration.get("protectedGrading") is not True:
            raise CliError("Use --allow-synthetic-names only to prepare a protected synthetic question study.")
        if registration.get("broadMetastoreOwner"):
            raise CliError(PREPARE_RESTRICTED)
    mode = None
    if registration.get("protectedGrading"):
        require_protected_study(study)
        mode = "allowSyntheticNames" if synthetic else "controlledQuery" if controlled else default_reader_mode(study, registration)
        if mode == "controlledQuery":
            require_controlled_query(study, registration.get("model"))
    if not interactive(args):
        return {
            "state": "review",
            "studyId": sid,
            "revision": study["revision_num"],
            **reader_flags(mode),
            **({"visibilityScope": READER_NOTICES[mode]} if mode else {}),
            "next": (f"Review eval access {sid} --prepare-readers --controlled-query in an interactive terminal."
                     if mode == "controlledQuery" else "Review --prepare-readers --allow-synthetic-names in an interactive terminal."
                     if synthetic else "Open /readers in terminal Studio to review two existing readers, their catalogs and the protected reference."),
        }

    fields = _inputs()
    _same(client, path, study, access)
    expiry = int(time.time()) + 86400
    profile, report = _review_plan(args, client, study, registration, fields, expiry, mode)
    mode = reader_mode(profile, private=True)
    body = _canonical(profile)
    digest = hashlib.sha256(body).hexdigest()
    decision = review(
        args,
        "Review this private operator request. Saving creates only a local file. No permissions or study settings change.",
        {
            "scope": profile,
            "metadataChecks": report,
            "modelPolicy": access.get("modelPolicy", "unverified"),
            "limits": "The operator must confirm the intended objects and snapshot. Tool discovery cannot prove domain isolation.",
            "profileDigest": digest,
            **reader_flags(mode),
            **({"visibilityScope": READER_NOTICES[mode]} if mode else {}),
        },
        "save request " + digest[:12],
        SYNTHETIC_ATTESTATION if synthetic else "",
    )
    if decision:
        return decision
    # Re-read each permission in case it changed while the review was open.
    current, checks = _review_plan(args, client, study, registration, fields, expiry, mode)
    if _canonical(current) != body or _canonical(checks) != _canonical(report):
        raise CliError(_CHANGED)
    _same(client, path, study, access)
    file = _private_copy(sid, body)
    return {
        "state": "request_saved",
        "studyId": sid,
        "revision": study["revision_num"],
        "localRequest": str(file),
        "profileDigest": digest,
        "accessChanged": False,
        **reader_flags(mode),
        "next": (reader_setup_message(sid) if access.get("modelPolicy") != "enabled" else
                 f"Review this file privately with the data owner. A workspace administrator can use eval access {sid} --register-readers REQUEST.json."),
    }


class _OperatorAdapter(_WorkspaceAdapter):
    """Allow one parameter-free run of the exact reviewed operator Job."""

    _expected = None

    def submit(self, ws, job_id, key):
        self._expected = (
            ws.config.host + "/api/2.2/jobs/run-now",
            {"job_id": job_id, "idempotency_token": key},
        )
        try:
            return ws.jobs.run_now(job_id=job_id, idempotency_token=key).response.run_id
        finally:
            self._expected = None

    def _allow(self, request):
        if request.method == "GET":
            return True
        expected, self._expected = self._expected, None
        if not expected or request.method != "POST" or request.url != expected[0]:
            return False
        raw = request.body
        if isinstance(raw, str):
            raw = raw.encode()
        return isinstance(raw, bytes) and _canonical(_object(raw)) == _canonical(expected[1])


def _administrative_job(ws, client, registration, profile):
    try:
        return _verified_job(ws, client, registration, profile)
    except PermissionDenied:
        raise CliError(
            "Cannot inspect registration permissions. Ask an account administrator to check "
            "the operator Job, the dedicated group and the two service principal manager roles."
        ) from None
    except (NotFound, AttributeError, KeyError, IndexError, TypeError, ValueError):
        raise CliError(
            "Could not verify the dedicated registration Job, its controller or the empty model group. "
            "Check the installed release and reader model opt-in."
        ) from None


def _require_operator(ws, client, target):
    from .onboarding import _direct_approval

    user = ws.current_user.me()
    if (
        ws.config.host != client.workspace_url
        or str(ws.get_workspace_id()) != client.workspace_id
        or _human(ws) != client.user
        or user.user_name.lower() != client.user
        or not any(g.display == "admins" for g in user.groups or [])
        or _direct_approval(ws, target, str(user.id), client.workspace_id) is not True
    ):
        raise CliError(
            "Reader setup requires the signed-in study owner, workspace administrator and direct kit approver."
        )


def _verified_job(ws, client, registration, profile):
    from .reader_group import assigned

    target = registration["suite"].split("/")[1]
    _require_operator(ws, client, target)
    # A manual registration must never occupy the lifecycle controller's only slot.
    name = "cap-studio-reader-register"
    (listed,) = ws.jobs.list(name=name)
    job = ws.jobs.get(job_id=listed.job_id)
    (task,) = job.settings.tasks
    (ci,) = ws.service_principals.list(filter='displayName eq "cap-ci"')
    if (
        not ci.active
        or not ci.application_id
        or job.run_as_user_name != ci.application_id
        or job.job_id != listed.job_id
        or job.settings.name != name
        or job.settings.parameters
        or job.settings.max_concurrent_runs != 1
        or job.has_more
        or job.next_page_token
        or job.settings.trigger
        or job.settings.schedule
        or job.settings.continuous
        or task.task_key != "register"
        or task.environment_key != "registration"
        or task.disable_auto_optimization is not True
        or task.max_retries not in (None, 0)
        or task.python_wheel_task.package_name != "cap_kit_evals"
        or task.python_wheel_task.entry_point != "run"
        or task.python_wheel_task.named_parameters
        or task.python_wheel_task.parameters[0] != "evals/harbor/cap_harbor/reader_registration.py"
    ):
        raise CliError("Check the dedicated registration Job. It must be separate from the cleanup controller.")
    (companion,) = ws.jobs.list(name="cap-studio-reader-access")
    controller = ws.jobs.get(job_id=companion.job_id)
    (lifecycle,) = controller.settings.tasks
    if (
        companion.job_id == job.job_id
        or controller.job_id != companion.job_id
        or controller.run_as_user_name != ci.application_id
        or controller.settings.name != "cap-studio-reader-access"
        or controller.settings.trigger.pause_status.value != "UNPAUSED"
        or lifecycle.task_key != "manage"
        or lifecycle.python_wheel_task.parameters[0] != "evals/harbor/cap_harbor/reader_controller.py"
        or lifecycle.python_wheel_task.parameters[1:] != task.python_wheel_task.parameters[1:]
    ):
        raise CliError("Check the installed reader controller and its cleanup trigger.")
    account = ws.api_client.do("GET", "/.well-known/databricks-config")["account_id"]
    if not re.fullmatch(r"[a-f0-9-]{36}", account):
        raise CliError(_CHANGED)
    principal = "servicePrincipals/" + ci.application_id
    model_group = f"cap-study-model-{client.workspace_id}-{target}-{profile['model'].split('.')[-1]}"
    groups = ws.api_client.do(
        "GET",
        "/api/2.0/account/scim/v2/Groups",
        query={"filter": f'displayName eq "{model_group}"', "attributes": "id,displayName"},
    )
    (entry,) = groups["Resources"]
    if entry["displayName"] != model_group or not re.fullmatch(r"[1-9][0-9]{0,18}", entry["id"]):
        raise CliError(_CHANGED)
    group = ws.api_client.do("GET", "/api/2.0/account/scim/v2/Groups/" + entry["id"])
    if group.get("id") != entry["id"] or group.get("displayName") != model_group or any(
        group.get(k) for k in ("members", "roles", "groups", "entitlements")
    ):
        raise CliError("The dedicated model group must be empty and isolated before registration.")
    if not assigned(ws, entry["id"], model_group):
        raise CliError(
            "The account group is not assigned to this workspace. Review eval access STUDY_ID --connect-group first."
        )
    objects = [("groups/" + entry["id"], "roles/group.manager")]
    objects.extend(
        ("servicePrincipals/" + r["application_id"], "roles/servicePrincipal.manager")
        for r in profile["readers"]
    )
    for resource, role in objects:
        rules = ws.account_access_control_proxy.get_rule_set(
            name=f"accounts/{account}/{resource}/ruleSets/default", etag=""
        )
        if not any(
            rule.role == role and principal in (rule.principals or []) for rule in rules.grant_rules or []
        ):
            raise CliError(
                "Ask an account administrator to confirm the operator's management permissions on the dedicated group and both readers."
            )
    return job.job_id, ci.application_id


def _original(r, job, run, actors):
    history = r.repair_history or []
    return (
        r.job_id == job
        and r.run_id == run
        and r.job_run_id in (None, run)
        and r.run_type == jobs.RunType.JOB_RUN
        and r.trigger == jobs.TriggerType.ONE_TIME
        and r.creator_user_name in actors
        and not r.has_more
        and not r.next_page_token
        and not r.job_parameters
        and not (r.overriding_parameters and r.overriding_parameters.as_dict())
        and not (r.trigger_info and r.trigger_info.as_dict())
        and r.attempt_number in (None, 0)
        and r.original_attempt_run_id in (None, run)
        and len(history) <= 1
        and all(item.type == jobs.RepairHistoryItemType.ORIGINAL for item in history)
        and len(r.tasks or []) <= 1
        and all(task.task_key == "register" and task.attempt_number in (None, 0) for task in r.tasks or [])
    )


def _accepting_run(ws, job, run, actors):
    # Run Now may return an old terminal run for a repeated idempotency token.
    # A new request needs a fresh human review and a new expiry, never an automatic retry.
    r = ws.jobs.get_run(run_id=run, include_history=True)
    states = [s.value for s in (r.status and r.status.state, r.state and r.state.life_cycle_state) if s]
    tasks = r.tasks or []
    return (
        _original(r, job, run, actors)
        and bool(states)
        and all(s in ("QUEUED", "PENDING", "RUNNING") for s in states)
        and not r.end_time
        and (len(tasks) == 1 or (not tasks and "RUNNING" not in states))
        and all(
            not task.end_time
            and (not task.status or not task.status.state or task.status.state.value in ("PENDING", "RUNNING"))
            and (not task.state or not task.state.life_cycle_state or task.state.life_cycle_state.value in ("PENDING", "RUNNING"))
            for task in tasks
        )
    )


def _wait_for_operator(ws, job, run, actors, profile):
    # The App has no Jobs OAuth scope. It checks these same operator-created
    # bytes through delegated file reads, separately from the CLI's Jobs check.
    catalog = profile["model"].split("/")[1].split(".")[0]
    env = profile["suite"].split("/")[1]
    path = f"/Volumes/{catalog}/cap_ops/inputs/_studio_readers/{env}/registration-open/{run}.json"
    deadline = time.monotonic() + 360
    while time.monotonic() < deadline:
        if not _accepting_run(ws, job, run, actors):
            return False
        try:
            with ws.files.download(path).contents as stream:
                raw = stream.read(1025)
        except NotFound:
            time.sleep(4)
            continue
        opened = _object(raw).get("opened_at")
        if type(opened) is not int or not opened <= time.time() < opened + 150:
            return False
        expected = {
            "version": 1,
            "workspace_id": profile["workspace_id"],
            "catalog": catalog,
            "env": env,
            "warehouse_id": profile["warehouse_id"],
            "job": str(job),
            "run": str(run),
            "opened_at": opened,
            "expires_at": opened + 150,
        }
        return _canonical(expected) == raw and _accepting_run(ws, job, run, actors)
    return False


def _succeeded(item):
    """Require explicit success and reject disagreements between the two Jobs status formats."""
    modern, legacy = item.status, item.state
    details = modern and modern.termination_details
    if modern and modern.state != jobs.RunLifecycleStateV2State.TERMINATED:
        return False
    if legacy and legacy.life_cycle_state not in (None, jobs.RunLifeCycleState.TERMINATED):
        return False
    if details and (
        details.code != jobs.TerminationCodeCode.SUCCESS
        or details.type not in (None, jobs.TerminationTypeType.SUCCESS)
    ):
        return False
    if legacy and legacy.result_state not in (None, jobs.RunResultState.SUCCESS):
        return False
    return bool(details or (legacy and legacy.result_state == jobs.RunResultState.SUCCESS))


def _registered(ws, job, run, actors, client, path, study, digest, mode):
    deadline = time.monotonic() + 600
    while time.monotonic() < deadline:
        current = ws.jobs.get_run(run_id=run, include_history=True)
        if not _original(current, job, run, actors):
            return False
        if _succeeded(current):
            if not current.tasks or not _succeeded(current.tasks[0]):
                return False
            check = client.get(path + "/reader-access")
            return (
                check.get("state") == "available"
                and check.get("studyId") == path.rsplit("/", 1)[1]
                and type(check.get("revision")) is int and check["revision"] == study["revision_num"]
                and check.get("pair") == digest
                and _review_mode(check, study) == mode and not metastore_blocked(check)
            )
        if (
            current.end_time
            or (current.status and current.status.state == jobs.RunLifecycleStateV2State.TERMINATED)
            or (current.state and current.state.result_state)
        ):
            return False
        time.sleep(4)
    return False


def _review_file(location, study, registration, args, client):
    from .design import design_file

    profile = design_file(location)
    try:
        mode = reader_mode(profile, private=True)
        left, right = profile["readers"]
        fields = (
            (left["label"], left["tables"][0].split(".")[0]),
            (right["label"], right["tables"][0].split(".")[0]),
            profile["protected"],
            profile["minutes"],
        )
        expiry = profile["expires_at"]
        if type(expiry) is not int or not time.time() + 600 + fields[-1] * 60 < expiry <= time.time() + 86400:
            raise ValueError()
        live, report = _review_plan(args, client, study, registration, fields, expiry, mode)
        if len(_canonical(live)) > 60000 or _canonical(live) != _canonical(profile):
            raise ValueError()
    except (KeyError, AttributeError, ValueError, IndexError, TypeError):
        raise CliError(
            "The request expired or no longer matches the readers. Prepare a new private request."
        ) from None
    if report.get("modelGroupExecute") is not True:
        raise CliError(
            "The dedicated reader group needs the kit's reviewed model opt-in before registration."
        )
    return live, report


def register_readers(args, client, study, access):
    sid, path, registration = _scope(client, study, access)
    if "reader_registration" not in client.features:
        raise CliError("Upgrade Studio and the operator Job together before registering readers.")
    if access.get("modelPolicy") != "enabled":
        raise CliError("Verify the kit's dedicated reader model group, publication and model opt-in first.")
    if not interactive(args):
        return {
            "state": "review",
            "studyId": sid,
            "revision": study["revision_num"],
            "next": "Review the request privately with the data owner and run registration in an interactive terminal.",
        }
    _same(client, path, study, access)
    profile, report = _review_file(args.register_readers, study, registration, args, client)
    mode = reader_mode(profile, private=True)
    synthetic = mode == "allowSyntheticNames"
    digest = hashlib.sha256(_canonical(profile)).hexdigest()
    with _sdk_call(), closing(_WorkspaceAdapter()) as reader:
        job, ci = _administrative_job(_workspace(args.profile, reader), client, registration, profile)
    revision = study["revision_num"]
    answer = review(
        args,
        "Register this exact pair for a later, separately approved measurement. A model-free Job uses compute.",
        {
            "studyId": sid,
            "revision": revision,
            "registrationJob": job,
            "teamReviewedScope": profile,
            "profileDigest": digest,
            "checks": report,
            **reader_flags(mode),
            **({"visibilityScope": READER_NOTICES[mode]} if mode else {}),
            "limits": "Confirm the scope with the data owner. Registration grants no runtime access, launches no trials and cannot prove data equivalence or metadata isolation.",
        },
        "register readers " + digest[:12],
        SYNTHETIC_ATTESTATION if synthetic else "",
    )
    if answer:
        return answer
    current, checks = _review_file(args.register_readers, study, registration, args, client)
    if hashlib.sha256(_canonical(current)).hexdigest() != digest or _canonical(checks) != _canonical(report):
        raise CliError(_CHANGED)
    _same(client, path, study, access)
    key = hashlib.sha256(
        _canonical(
            ["reader-registration-v1", client.workspace_id, client.build_id, job, sid, revision, digest]
        )
    ).hexdigest()
    notice = (
        f"Could not confirm registration. Check Job {job} and eval access {sid} before doing anything else."
    )
    with _sdk_call(), closing(_OperatorAdapter()) as runner:
        ws = _workspace(args.profile, runner)
        if _administrative_job(ws, client, registration, profile) != (job, ci):
            raise CliError(_CHANGED)
        try:
            run = runner.submit(ws, job, key)
            if type(run) is not int or not 0 < run < 2**63:
                raise CliError(notice)
            print(f"Waiting for registration run {run} to confirm it can accept the request…", file=sys.stderr, flush=True)
            accepting = _wait_for_operator(ws, job, run, (ci, client.user), profile)
        except Exception:
            raise CliError(notice) from None
        if not accepting:
            prepare = f"eval access {sid} --prepare-readers --allow-synthetic-names" if synthetic else "/readers"
            if mode == "controlledQuery":
                prepare = f"eval access {sid} --prepare-readers --controlled-query"
            raise CliError(
                f"Registration run {run} is not accepting a request. Check eval access {sid} and the Job. "
                f"If the run ended without registration, use {prepare} to prepare and review a fresh request."
            )
    payload = {"run": str(run), "revision": revision, "profile": profile, "profileDigest": digest}
    try:
        result = client.post(path + "/reader-registration", payload)
        if _canonical(result) != _canonical({
            "state": "recorded",
            "studyId": sid,
            "revision": revision,
            "run": str(run),
            "profileDigest": digest,
            **(reader_flags(mode) if mode == "controlledQuery" else {}),
        }):
            raise CliError(notice)
    except Exception:
        raise CliError(f"Check registration run {run}. No confirmation was repeated. " + notice) from None
    print(f"Decision recorded. Verifying registration run {run} and the installed pair…", file=sys.stderr, flush=True)
    with _sdk_call(), closing(_WorkspaceAdapter()) as reader:
        try:
            ws = _workspace(args.profile, reader)
            if (
                ws.config.host != client.workspace_url
                or str(ws.get_workspace_id()) != client.workspace_id
                or _human(ws) != client.user
                or not _registered(ws, job, run, (ci, client.user), client, path, study, digest, mode)
            ):
                raise CliError(notice)
        except Exception:
            raise CliError(f"Check registration run {run}. No confirmation was repeated. " + notice) from None
    return {
        **result,
        "state": "registered",
        **reader_flags(mode),
        "next": f"Review the benchmark and eval access {sid}. Temporary access still requires separate approval.",
    }
